package ai.openclaw.android.node

import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.URI

/**
 * Decides which URLs the node canvas WebView may show.
 *
 * Allowed: the bundled scaffold, public https hosts, and `/__openclaw__/` paths on the
 * gateway-advertised canvas host. Loopback, private, link-local, and LAN-only names are rejected.
 *
 * Hosts are classified from the URL text only. There is no DNS lookup to race; https makes
 * WebView's TLS check bind the connection to the hostname that was classified here.
 */
object CanvasUrlPolicy {
  const val SCAFFOLD_URL = "file:///android_asset/CanvasScaffold/scaffold.html"
  private const val CANVAS_HOST_PATH_PREFIX = "/__openclaw__/"

  private val blockedHostSuffixes =
    listOf(
      ".localhost",
      ".local",
      ".localdomain",
      ".lan",
      ".home",
      ".internal",
      ".intranet",
      ".corp",
      ".private",
      ".arpa",
      ".ts.net",
      ".tailscale.net",
    )

  fun isScaffold(url: String): Boolean = url.substringBefore('#') == SCAFFOLD_URL

  /** Whether an agent-supplied (non-scaffold) URL may be loaded. */
  fun isAllowedRemote(url: String, trustedCanvasHostUrl: String?): Boolean {
    val uri = parse(url) ?: return false
    if (isTrustedCanvasHostUrl(uri, trustedCanvasHostUrl)) return true
    return uri.scheme.equals("https", ignoreCase = true) && isPublicHost(uri.host)
  }

  /** Whether the WebView may be on (or navigate its main frame to) [url]. */
  fun isAllowedDocument(url: String?, trustedCanvasHostUrl: String?): Boolean {
    val trimmed = url?.trim().orEmpty()
    if (trimmed.isEmpty() || trimmed == "about:blank") return true
    if (isScaffold(trimmed)) return true
    return isAllowedRemote(trimmed, trustedCanvasHostUrl)
  }

  private fun parse(url: String): URI? {
    // Chromium strips or reinterprets these; java.net.URI would not see the same host.
    if (url.any { it.code <= 0x20 || it.code == 0x7f || it == '\\' }) return null
    val uri = runCatching { URI(url) }.getOrNull() ?: return null
    if (!uri.isAbsolute || uri.isOpaque) return null
    if (uri.rawUserInfo != null) return null
    if (uri.host.isNullOrEmpty()) return null
    return uri
  }

  private fun isTrustedCanvasHostUrl(uri: URI, trustedRaw: String?): Boolean {
    val trusted = trustedRaw?.trim()?.takeIf { it.isNotEmpty() }?.let(::parse) ?: return false
    val scheme = uri.scheme.lowercase()
    if (scheme != "http" && scheme != "https") return false
    if (scheme != trusted.scheme.lowercase()) return false
    if (!uri.host.equals(trusted.host, ignoreCase = true)) return false
    if (effectivePort(uri) != effectivePort(trusted)) return false
    val rawPath = uri.rawPath ?: return false
    if (!rawPath.startsWith(CANVAS_HOST_PATH_PREFIX)) return false
    // Keep the path inside the prefix: no dot segments or encoded separators.
    val lowered = rawPath.lowercase()
    if (lowered.contains("%2e") || lowered.contains("%2f") || lowered.contains("%5c")) return false
    if (rawPath.split('/').any { it == "." || it == ".." }) return false
    return true
  }

  private fun effectivePort(uri: URI): Int {
    if (uri.port != -1) return uri.port
    return if (uri.scheme.equals("https", ignoreCase = true)) 443 else 80
  }

  private fun isPublicHost(rawHost: String): Boolean {
    val lowered = rawHost.lowercase()
    if (lowered.startsWith("[")) {
      if (!lowered.endsWith("]")) return false
      val addr = parseIpv6Literal(lowered.substring(1, lowered.length - 1)) ?: return false
      return isPublicAddress(addr)
    }
    val host = lowered.trimEnd('.')
    if (host.isEmpty() || host.contains(':') || host.contains('%')) return false
    val labels = host.split('.')
    if (labels.any { it.isEmpty() }) return false

    // Chromium canonicalizes hosts ending in a numeric label as IPv4 (decimal, octal, hex,
    // and 1-4 part forms), so classify them the same way.
    if (endsInNumber(labels)) {
      val bytes = parseWhatwgIpv4(labels) ?: return false
      return isPublicAddress(InetAddress.getByAddress(bytes))
    }

    if (labels.size < 2) return false
    if (host == "localhost") return false
    return blockedHostSuffixes.none { host.endsWith(it) }
  }

  private fun endsInNumber(labels: List<String>): Boolean {
    val last = labels.last()
    if (last.all { it in '0'..'9' }) return true
    return (last.startsWith("0x") && last.drop(2).all { it in '0'..'9' || it in 'a'..'f' })
  }

  private fun parseWhatwgIpv4(labels: List<String>): ByteArray? {
    if (labels.size > 4) return null
    val numbers = labels.map { parseIpv4Number(it) ?: return null }
    for (i in 0 until numbers.size - 1) {
      if (numbers[i] > 255) return null
    }
    val lastLimit = 1L shl (8 * (5 - numbers.size))
    if (numbers.last() >= lastLimit) return null
    var value = numbers.last()
    for (i in 0 until numbers.size - 1) {
      value += numbers[i] shl (8 * (3 - i))
    }
    return byteArrayOf(
      (value shr 24).toByte(),
      (value shr 16).toByte(),
      (value shr 8).toByte(),
      value.toByte(),
    )
  }

  private fun parseIpv4Number(part: String): Long? {
    val (digits, radix) =
      when {
        part.startsWith("0x") -> part.drop(2) to 16
        part.length > 1 && part.startsWith("0") -> part.drop(1) to 8
        else -> part to 10
      }
    if (digits.isEmpty()) return if (radix == 16) 0L else null
    if (digits.length > 12) return null
    return digits.toLongOrNull(radix)
  }

  private fun parseIpv6Literal(literal: String): InetAddress? {
    if (literal.isEmpty() || !literal.contains(':')) return null
    // Hex, colons, and dots only: InetAddress then parses a literal and never resolves a name.
    if (!literal.all { it in '0'..'9' || it in 'a'..'f' || it == ':' || it == '.' }) return null
    return runCatching { InetAddress.getByName(literal) }.getOrNull()
  }

  private fun isPublicAddress(addr: InetAddress): Boolean {
    if (
      addr.isAnyLocalAddress ||
        addr.isLoopbackAddress ||
        addr.isLinkLocalAddress ||
        addr.isSiteLocalAddress ||
        addr.isMulticastAddress
    ) {
      return false
    }
    val b = addr.address
    return when (addr) {
      is Inet4Address -> isPublicIpv4(b)
      is Inet6Address -> isPublicIpv6(b)
      else -> false
    }
  }

  private fun isPublicIpv4(b: ByteArray): Boolean {
    val a0 = b[0].toInt() and 0xff
    val a1 = b[1].toInt() and 0xff
    val a2 = b[2].toInt() and 0xff
    return when {
      a0 == 0 -> false
      a0 == 10 -> false
      a0 == 127 -> false
      a0 == 100 && a1 in 64..127 -> false
      a0 == 169 && a1 == 254 -> false
      a0 == 172 && a1 in 16..31 -> false
      a0 == 192 && a1 == 168 -> false
      a0 == 192 && a1 == 0 && a2 == 0 -> false
      a0 == 198 && a1 in 18..19 -> false
      a0 >= 224 -> false
      else -> true
    }
  }

  private fun isPublicIpv6(b: ByteArray): Boolean {
    val u = IntArray(16) { b[it].toInt() and 0xff }
    // IPv4-compatible (::a.b.c.d) and IPv4-mapped (::ffff:a.b.c.d).
    if ((0 until 10).all { u[it] == 0 } &&
      ((u[10] == 0 && u[11] == 0) || (u[10] == 0xff && u[11] == 0xff))
    ) {
      return isPublicIpv4(b.copyOfRange(12, 16))
    }
    // NAT64 well-known prefix 64:ff9b::/96 embeds an IPv4 address; 64:ff9b:1::/48 is local-use.
    if (u[0] == 0x00 && u[1] == 0x64 && u[2] == 0xff && u[3] == 0x9b) {
      if ((4 until 12).all { u[it] == 0 }) return isPublicIpv4(b.copyOfRange(12, 16))
      return false
    }
    // 6to4 2002::/16 embeds an IPv4 address.
    if (u[0] == 0x20 && u[1] == 0x02) return isPublicIpv4(b.copyOfRange(2, 6))
    // Teredo 2001::/32 and documentation 2001:db8::/32.
    if (u[0] == 0x20 && u[1] == 0x01 && u[2] == 0x00 && u[3] == 0x00) return false
    if (u[0] == 0x20 && u[1] == 0x01 && u[2] == 0x0d && u[3] == 0xb8) return false
    // Unique local fc00::/7, link/site-local fe80::/10 and fec0::/10, multicast ff00::/8.
    if ((u[0] and 0xfe) == 0xfc) return false
    if (u[0] == 0xfe && (u[1] and 0x80) == 0x80) return false
    if (u[0] == 0xff) return false
    // Discard-only 100::/64.
    if (u[0] == 0x01 && (1 until 8).all { u[it] == 0 }) return false
    return true
  }
}
