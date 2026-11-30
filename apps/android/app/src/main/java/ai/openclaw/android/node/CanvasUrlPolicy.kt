package ai.openclaw.android.node

/**
 * Decides which targets the canvas WebView may load, and which pages agent reads (`canvas.eval`,
 * `canvas.snapshot`) may return without asking the user.
 *
 * Hosts are parsed the way Chromium's URL parser reads them (numeric, octal, hex, short-form and
 * trailing-dot IPv4, bracketed IPv6), and anything that parser would rewrite (backslashes,
 * whitespace, percent escapes or non-ASCII in the host, missing `//`) is refused instead of guessed.
 */
object CanvasUrlPolicy {
  sealed interface Verdict {
    /** Bundled scaffold, the gateway canvas host, or an empty document. */
    data object Trusted : Verdict

    /** A public web origin: it may load, but reading it back needs on-device confirmation. */
    data object PublicWeb : Verdict

    data class Blocked(val reason: String) : Verdict
  }

  sealed interface Host {
    data class Ipv4(val address: Long) : Host

    data class Ipv6(val hextets: List<Int>) : Host

    data class Domain(val name: String) : Host
  }

  data class HttpUrl(val scheme: String, val host: Host, val port: Int, val path: String)

  const val SCAFFOLD_URL = "file:///android_asset/CanvasScaffold/scaffold.html"

  private val gatewayCanvasPathPrefixes = listOf("/__openclaw__/canvas", "/__openclaw__/a2ui")

  private val localDomainSuffixes =
    listOf(
      ".localhost",
      ".local",
      ".internal",
      ".lan",
      ".home",
      ".home.arpa",
      ".localdomain",
      ".intranet",
      ".ts.net",
      ".tailscale.net",
    )

  private val schemeRegex = Regex("^[a-zA-Z][a-zA-Z0-9+.-]*$")

  fun evaluate(raw: String, canvasHostUrl: String?): Verdict {
    val url = raw.trim()
    if (url.isEmpty()) return Verdict.Blocked("empty URL")
    if (url.any { it == '\\' || it.isWhitespace() || it.code < 0x20 || it.code == 0x7f }) {
      return Verdict.Blocked("invalid URL")
    }
    val colon = url.indexOf(':')
    if (colon <= 0) return Verdict.Blocked("only http(s) canvas URLs are allowed")
    val scheme = url.substring(0, colon)
    if (!schemeRegex.matches(scheme)) return Verdict.Blocked("invalid URL")
    when (scheme.lowercase()) {
      "about" -> {
        val lower = url.lowercase()
        return if (lower == "about:blank" || lower == "about:srcdoc") Verdict.Trusted
        else Verdict.Blocked("unsupported about: URL")
      }
      "file" -> {
        val withoutFragment = url.substringBefore('#').substringBefore('?')
        return if (withoutFragment == SCAFFOLD_URL) Verdict.Trusted
        else Verdict.Blocked("file URLs are not allowed")
      }
      "http", "https" -> Unit
      else -> return Verdict.Blocked("only http(s) canvas URLs are allowed")
    }
    val parsed = parseHttpUrl(url) ?: return Verdict.Blocked("invalid URL")
    if (parsed is ParseResult.Credentials) {
      return Verdict.Blocked("URLs with embedded credentials are not allowed")
    }
    val http = (parsed as ParseResult.Ok).url
    if (isGatewayCanvasUrl(http, canvasHostUrl)) return Verdict.Trusted
    if (isLocal(http.host)) {
      return Verdict.Blocked("private, loopback, link-local, and local-network hosts are not allowed")
    }
    return Verdict.PublicWeb
  }

  /** True when [raw] is an http(s)/ws(s) URL whose host is private or local and not the canvas host. */
  fun isPrivateNetworkRequest(raw: String, canvasHostUrl: String?): Boolean {
    val url = raw.trim()
    val colon = url.indexOf(':')
    if (colon <= 0) return false
    val scheme = url.substring(0, colon).lowercase()
    val httpLike =
      when (scheme) {
        "http", "https" -> url
        "ws" -> "http" + url.substring(colon)
        "wss" -> "https" + url.substring(colon)
        else -> return false
      }
    val parsed = parseHttpUrl(httpLike) ?: return true
    val http = (parsed as? ParseResult.Ok)?.url ?: return true
    if (isSameOrigin(http, canvasHostUrl)) return false
    return isLocal(http.host)
  }

  fun hostOf(raw: String): Host? {
    val parsed = parseHttpUrl(raw.trim()) as? ParseResult.Ok ?: return null
    return parsed.url.host
  }

  fun isSameOrigin(url: HttpUrl, canvasHostUrl: String?): Boolean {
    val base = canvasHostUrl?.trim()?.takeIf { it.isNotEmpty() } ?: return false
    val parsed = parseHttpUrl(base) as? ParseResult.Ok ?: return false
    val other = parsed.url
    return other.scheme == url.scheme && other.host == url.host && other.port == url.port
  }

  private sealed interface ParseResult {
    data class Ok(val url: HttpUrl) : ParseResult

    data object Credentials : ParseResult
  }

  private fun parseHttpUrl(url: String): ParseResult? {
    val colon = url.indexOf(':')
    if (colon <= 0) return null
    val scheme = url.substring(0, colon).lowercase()
    if (scheme != "http" && scheme != "https") return null
    val rest = url.substring(colon + 1)
    if (!rest.startsWith("//")) return null
    val afterSlashes = rest.substring(2)
    val authorityEnd = afterSlashes.indexOfFirst { it == '/' || it == '?' || it == '#' }
    val authority = if (authorityEnd < 0) afterSlashes else afterSlashes.substring(0, authorityEnd)
    val remainder = if (authorityEnd < 0) "" else afterSlashes.substring(authorityEnd)
    if (authority.contains('@')) return ParseResult.Credentials
    val rawHost: String
    val portText: String?
    if (authority.startsWith("[")) {
      val close = authority.indexOf(']')
      if (close < 0) return null
      rawHost = authority.substring(0, close + 1)
      val tail = authority.substring(close + 1)
      portText =
        when {
          tail.isEmpty() -> null
          tail.startsWith(":") -> tail.substring(1)
          else -> return null
        }
    } else {
      val portColon = authority.indexOf(':')
      rawHost = if (portColon < 0) authority else authority.substring(0, portColon)
      portText = if (portColon < 0) null else authority.substring(portColon + 1)
    }
    val defaultPort = if (scheme == "https") 443 else 80
    val port =
      when {
        portText == null || portText.isEmpty() -> defaultPort
        portText.all { it in '0'..'9' } && portText.length <= 5 -> portText.toInt().takeIf { it <= 65535 } ?: return null
        else -> return null
      }
    val host = parseHost(rawHost) ?: return null
    val path = remainder.substringBefore('?').substringBefore('#').ifEmpty { "/" }
    return ParseResult.Ok(HttpUrl(scheme, host, port, path))
  }

  fun parseHost(raw: String): Host? {
    val host = raw.lowercase()
    if (host.startsWith("[")) {
      if (!host.endsWith("]") || host.length <= 2) return null
      return parseIpv6(host.substring(1, host.length - 1))?.let { Host.Ipv6(it) }
    }
    if (host.isEmpty() || !host.all { it in 'a'..'z' || it in '0'..'9' || it == '-' || it == '.' || it == '_' }) {
      return null
    }
    if (endsInNumber(host)) {
      return parseIpv4(host)?.let { Host.Ipv4(it) }
    }
    val domain = host.trimEnd('.')
    if (domain.isEmpty() || domain.startsWith(".") || domain.contains("..")) return null
    return Host.Domain(domain)
  }

  fun isLocal(host: Host): Boolean =
    when (host) {
      is Host.Ipv4 -> isLocalIpv4(host.address)
      is Host.Ipv6 -> isLocalIpv6(host.hextets)
      is Host.Domain ->
        host.name == "localhost" ||
          localDomainSuffixes.any { host.name.endsWith(it) } ||
          // Single-label names resolve via LAN DNS, mDNS, or MagicDNS.
          !host.name.contains('.')
    }

  private fun endsInNumber(host: String): Boolean {
    val parts = host.split('.').toMutableList()
    if (parts.last().isEmpty()) {
      if (parts.size == 1) return false
      parts.removeAt(parts.size - 1)
    }
    val last = parts.last()
    if (last.isEmpty()) return false
    if (last.all { it in '0'..'9' }) return true
    return parseIpv4Number(last) != null
  }

  private fun parseIpv4Number(part: String): Long? {
    if (part.isEmpty()) return null
    var digits = part
    var radix = 10
    if (digits.length >= 2 && digits.startsWith("0x")) {
      digits = digits.substring(2)
      radix = 16
    } else if (digits.length >= 2 && digits.startsWith("0")) {
      digits = digits.substring(1)
      radix = 8
    }
    if (digits.isEmpty()) return 0
    if (!digits.all { it in '0'..'9' || it in 'a'..'f' }) return null
    if (digits.length > 32) return null
    return digits.toBigIntegerOrNull(radix)?.takeIf { it.bitLength() <= 40 }?.toLong()
  }

  private fun parseIpv4(host: String): Long? {
    val parts = host.split('.').toMutableList()
    if (parts.size > 1 && parts.last().isEmpty()) parts.removeAt(parts.size - 1)
    if (parts.size !in 1..4) return null
    val numbers = parts.map { parseIpv4Number(it) ?: return null }
    if (numbers.dropLast(1).any { it > 255 }) return null
    val limit = 1L shl (8 * (5 - numbers.size))
    val last = numbers.last()
    if (last >= limit) return null
    var address = last
    numbers.dropLast(1).forEachIndexed { index, value -> address += value shl (8 * (3 - index)) }
    return address.takeIf { it in 0..0xFFFF_FFFFL }
  }

  private fun parseIpv6(raw: String): List<Int>? {
    var input = raw
    if (input.isEmpty() || input.contains('%')) return null
    if (input.contains('.')) {
      val colon = input.lastIndexOf(':')
      if (colon < 0) return null
      val octets = input.substring(colon + 1).split('.')
      if (octets.size != 4) return null
      val values =
        octets.map { part ->
          if (part.isEmpty() || part.length > 3 || !part.all { it in '0'..'9' }) return null
          part.toInt().takeIf { it <= 255 } ?: return null
        }
      val high = (values[0] shl 8) or values[1]
      val low = (values[2] shl 8) or values[3]
      input = input.substring(0, colon + 1) + high.toString(16) + ":" + low.toString(16)
    }
    val halves = input.split("::")
    if (halves.size > 2) return null
    fun groups(text: String): List<String>? {
      if (text.isEmpty()) return emptyList()
      val parts = text.split(':')
      return if (parts.any { it.isEmpty() }) null else parts
    }
    val head = groups(halves[0]) ?: return null
    val all =
      if (halves.size == 2) {
        val tail = groups(halves[1]) ?: return null
        val missing = 8 - head.size - tail.size
        if (missing < 1) return null
        head + List(missing) { "0" } + tail
      } else {
        head
      }
    if (all.size != 8) return null
    return all.map { group ->
      if (group.length > 4 || !group.all { it in '0'..'9' || it in 'a'..'f' }) return null
      group.toInt(16)
    }
  }

  private fun isLocalIpv4(address: Long): Boolean {
    val a = (address shr 24) and 0xFF
    val b = (address shr 16) and 0xFF
    val c = (address shr 8) and 0xFF
    if (a == 0L || a == 10L || a == 127L) return true
    if (a == 169L && b == 254L) return true
    if (a == 172L && b in 16L..31L) return true
    if (a == 192L && b == 168L) return true
    if (a == 100L && b in 64L..127L) return true
    if (a == 192L && b == 0L && c == 0L) return true
    if (a == 198L && (b == 18L || b == 19L)) return true
    // Multicast and reserved (224.0.0.0/4 and 240.0.0.0/4).
    return a >= 224L
  }

  private fun isLocalIpv6(h: List<Int>): Boolean {
    if (h.size != 8) return true
    if (h.subList(0, 7).all { it == 0 } && h[7] <= 1) return true
    embeddedIpv4(h)?.let { return isLocalIpv4(it) }
    if ((h[0] and 0xFFC0) == 0xFE80) return true
    if ((h[0] and 0xFFC0) == 0xFEC0) return true
    if ((h[0] and 0xFE00) == 0xFC00) return true
    return (h[0] and 0xFF00) == 0xFF00
  }

  private fun embeddedIpv4(h: List<Int>): Long? {
    fun join(high: Int, low: Int): Long = (high.toLong() shl 16) or low.toLong()
    // IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d.
    if (h.subList(0, 5).all { it == 0 } && (h[5] == 0xFFFF || h[5] == 0)) return join(h[6], h[7])
    // NAT64 64:ff9b::/96 and 64:ff9b:1::/48.
    if (h[0] == 0x64 && h[1] == 0xFF9B && (h[2] == 0 || h[2] == 1) && h[3] == 0 && h[4] == 0 && h[5] == 0) {
      return join(h[6], h[7])
    }
    // 6to4 2002::/16.
    if (h[0] == 0x2002) return join(h[1], h[2])
    // Teredo 2001:0::/32 (client address is XOR-obfuscated).
    if (h[0] == 0x2001 && h[1] == 0) return join(h[6] xor 0xFFFF, h[7] xor 0xFFFF)
    return null
  }

  private fun isGatewayCanvasUrl(url: HttpUrl, canvasHostUrl: String?): Boolean {
    if (!isSameOrigin(url, canvasHostUrl)) return false
    // Chromium resolves dot segments (including %2e spellings); never trust a path that has them.
    val segments = url.path.split('/')
    if (segments.any { it == "." || it == ".." || it.lowercase().contains("%2e") }) return false
    return gatewayCanvasPathPrefixes.any { prefix -> url.path == prefix || url.path.startsWith("$prefix/") }
  }
}
