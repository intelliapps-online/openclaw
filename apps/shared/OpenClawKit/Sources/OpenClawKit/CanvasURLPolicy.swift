import Foundation

/// Decides which targets a node canvas may load, and which pages agent reads (`canvas.eval`,
/// `canvas.snapshot`) may return without asking the user.
///
/// Hosts are parsed the way WebKit's URL parser reads them (numeric, octal, hex, short-form and
/// trailing-dot IPv4, bracketed IPv6) so a spelling that WebKit treats as a private address is
/// never classified as a public name.
public enum OpenClawCanvasURLPolicy {
    public enum Verdict: Equatable, Sendable {
        /// Bundled canvas UI, the gateway canvas host, or an empty document.
        case trustedCanvas
        /// A public web origin: it may load, but reading it back needs on-device confirmation.
        case publicWeb
        case blocked(String)

        public var isBlocked: Bool {
            if case .blocked = self { return true }
            return false
        }
    }

    public enum Host: Equatable, Sendable {
        case ipv4(UInt32)
        case ipv6([UInt16])
        case domain(String)
    }

    public static let gatewayCanvasPathPrefixes = ["/__openclaw__/canvas", "/__openclaw__/a2ui"]

    private static let localDomainSuffixes = [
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
    ]

    public static func evaluate(
        _ url: URL,
        trustedFileURLs: [URL] = [],
        canvasHostURL: URL? = nil,
        trustedSchemes: Set<String> = []) -> Verdict
    {
        let scheme = url.scheme?.lowercased() ?? ""
        if trustedSchemes.contains(scheme) {
            return .trustedCanvas
        }
        switch scheme {
        case "about":
            let raw = url.absoluteString.lowercased()
            return raw == "about:blank" || raw == "about:srcdoc"
                ? .trustedCanvas
                : .blocked("unsupported about: URL")
        case "file":
            func canonicalPath(_ fileURL: URL) -> String {
                fileURL.standardizedFileURL.resolvingSymlinksInPath().path
            }
            let path = canonicalPath(url)
            if trustedFileURLs.contains(where: { canonicalPath($0) == path }) {
                return .trustedCanvas
            }
            return .blocked("file URLs are not allowed")
        case "http", "https":
            break
        default:
            return .blocked("only http(s) canvas URLs are allowed")
        }

        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return .blocked("invalid URL")
        }
        if components.percentEncodedUser != nil || components.percentEncodedPassword != nil {
            return .blocked("URLs with embedded credentials are not allowed")
        }
        guard let rawHost = components.percentEncodedHost, let host = self.parseHost(rawHost) else {
            return .blocked("invalid host")
        }
        if let canvasHostURL, self.isGatewayCanvasURL(
            scheme: scheme,
            host: host,
            port: components.port,
            path: components.percentEncodedPath,
            canvasHostURL: canvasHostURL)
        {
            return .trustedCanvas
        }
        if self.isLocal(host) {
            return .blocked("private, loopback, link-local, and local-network hosts are not allowed")
        }
        return .publicWeb
    }

    // MARK: - Host parsing

    public static func parseHost(_ raw: String) -> Host? {
        let host = raw.lowercased()
        if host.hasPrefix("[") {
            guard host.hasSuffix("]"), host.count > 2 else { return nil }
            return self.parseIPv6(String(host.dropFirst().dropLast())).map(Host.ipv6)
        }
        if host.contains(":") {
            return self.parseIPv6(host).map(Host.ipv6)
        }
        // Anything outside plain ASCII host characters (percent escapes, Unicode that IDNA could
        // map to digits or dots) is refused rather than guessed at.
        guard !host.isEmpty, host.unicodeScalars.allSatisfy(self.isPlainHostScalar) else { return nil }
        if self.endsInNumber(host) {
            return self.parseIPv4(host).map(Host.ipv4)
        }
        var domain = host
        while domain.hasSuffix(".") {
            domain.removeLast()
        }
        guard !domain.isEmpty, !domain.hasPrefix("."), !domain.contains("..") else { return nil }
        return .domain(domain)
    }

    public static func isLocal(_ host: Host) -> Bool {
        switch host {
        case let .ipv4(address):
            return self.isLocalIPv4(address)
        case let .ipv6(hextets):
            return self.isLocalIPv6(hextets)
        case let .domain(name):
            if name == "localhost" { return true }
            if self.localDomainSuffixes.contains(where: { name.hasSuffix($0) }) { return true }
            // Single-label names resolve via LAN DNS, mDNS, or MagicDNS.
            return !name.contains(".")
        }
    }

    private static func isPlainHostScalar(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar {
        case "a"..."z", "0"..."9", "-", ".", "_":
            true
        default:
            false
        }
    }

    /// WHATWG "ends in a number": hosts whose last label is numeric must parse as IPv4.
    private static func endsInNumber(_ host: String) -> Bool {
        var parts = host.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
        if parts.last == "" {
            if parts.count == 1 { return false }
            parts.removeLast()
        }
        guard let last = parts.last, !last.isEmpty else { return false }
        if last.unicodeScalars.allSatisfy({ ("0"..."9").contains($0) }) { return true }
        return self.parseIPv4Number(last) != nil
    }

    private static func parseIPv4Number(_ part: String) -> UInt64? {
        guard !part.isEmpty else { return nil }
        var digits = Substring(part)
        var radix = 10
        if digits.count >= 2, digits.hasPrefix("0x") {
            digits = digits.dropFirst(2)
            radix = 16
        } else if digits.count >= 2, digits.hasPrefix("0") {
            digits = digits.dropFirst()
            radix = 8
        }
        if digits.isEmpty { return 0 }
        guard digits.unicodeScalars.allSatisfy({ $0.properties.isASCIIHexDigit }) else { return nil }
        return UInt64(digits, radix: radix)
    }

    private static func parseIPv4(_ host: String) -> UInt32? {
        var parts = host.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
        if parts.last == "", parts.count > 1 {
            parts.removeLast()
        }
        guard (1...4).contains(parts.count) else { return nil }
        var numbers: [UInt64] = []
        for part in parts {
            guard let value = self.parseIPv4Number(part) else { return nil }
            numbers.append(value)
        }
        for value in numbers.dropLast() where value > 255 {
            return nil
        }
        let lastLimit = UInt64(1) << (8 * UInt64(5 - numbers.count))
        guard let last = numbers.last, last < lastLimit else { return nil }
        var address = last
        for (index, value) in numbers.dropLast().enumerated() {
            address += value << (8 * UInt64(3 - index))
        }
        return UInt32(exactly: address)
    }

    private static func parseIPv6(_ raw: String) -> [UInt16]? {
        var input = raw
        guard !input.isEmpty, !input.contains("%") else { return nil }
        if input.contains(".") {
            guard let colon = input.lastIndex(of: ":") else { return nil }
            let tail = String(input[input.index(after: colon)...])
            let parts = tail.split(separator: ".", omittingEmptySubsequences: false)
            guard parts.count == 4 else { return nil }
            var octets: [UInt16] = []
            for part in parts {
                guard !part.isEmpty, part.count <= 3,
                      part.unicodeScalars.allSatisfy({ ("0"..."9").contains($0) }),
                      let value = UInt16(part), value <= 255
                else { return nil }
                octets.append(value)
            }
            let high = String((octets[0] << 8) | octets[1], radix: 16)
            let low = String((octets[2] << 8) | octets[3], radix: 16)
            input = String(input[...colon]) + high + ":" + low
        }
        let halves = input.components(separatedBy: "::")
        guard halves.count <= 2 else { return nil }
        func groups(_ text: String) -> [String]? {
            if text.isEmpty { return [] }
            let parts = text.split(separator: ":", omittingEmptySubsequences: false).map(String.init)
            return parts.contains(where: \.isEmpty) ? nil : parts
        }
        guard let head = groups(halves[0]) else { return nil }
        var all = head
        if halves.count == 2 {
            guard let tail = groups(halves[1]) else { return nil }
            let missing = 8 - head.count - tail.count
            guard missing >= 1 else { return nil }
            all = head + Array(repeating: "0", count: missing) + tail
        }
        guard all.count == 8 else { return nil }
        var hextets: [UInt16] = []
        for group in all {
            guard group.count <= 4,
                  group.unicodeScalars.allSatisfy({ $0.properties.isASCIIHexDigit }),
                  let value = UInt16(group, radix: 16)
            else { return nil }
            hextets.append(value)
        }
        return hextets
    }

    private static func isLocalIPv4(_ address: UInt32) -> Bool {
        let a = (address >> 24) & 0xFF
        let b = (address >> 16) & 0xFF
        let c = (address >> 8) & 0xFF
        if a == 0 || a == 10 || a == 127 { return true }
        if a == 169, b == 254 { return true }
        if a == 172, (16...31).contains(b) { return true }
        if a == 192, b == 168 { return true }
        if a == 100, (64...127).contains(b) { return true }
        if a == 192, b == 0, c == 0 { return true }
        if a == 198, b == 18 || b == 19 { return true }
        // Multicast and reserved (224.0.0.0/3 covers 224/4 and 240/4).
        return a >= 224
    }

    private static func isLocalIPv6(_ h: [UInt16]) -> Bool {
        guard h.count == 8 else { return true }
        let firstSixZero = h[0...5].allSatisfy { $0 == 0 }
        if firstSixZero, h[6] == 0, h[7] <= 1 { return true }
        if let embedded = self.embeddedIPv4(h) {
            return self.isLocalIPv4(embedded)
        }
        if (h[0] & 0xFFC0) == 0xFE80 { return true }
        if (h[0] & 0xFFC0) == 0xFEC0 { return true }
        if (h[0] & 0xFE00) == 0xFC00 { return true }
        return (h[0] & 0xFF00) == 0xFF00
    }

    private static func embeddedIPv4(_ h: [UInt16]) -> UInt32? {
        func join(_ high: UInt16, _ low: UInt16) -> UInt32 {
            (UInt32(high) << 16) | UInt32(low)
        }
        // IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d.
        if h[0...4].allSatisfy({ $0 == 0 }), h[5] == 0xFFFF || h[5] == 0 {
            return join(h[6], h[7])
        }
        // NAT64 64:ff9b::/96 and 64:ff9b:1::/48.
        if h[0] == 0x0064, h[1] == 0xFF9B, h[2] == 0 || h[2] == 1, h[3] == 0, h[4] == 0, h[5] == 0 {
            return join(h[6], h[7])
        }
        // 6to4 2002::/16.
        if h[0] == 0x2002 {
            return join(h[1], h[2])
        }
        // Teredo 2001:0::/32 (client address is XOR-obfuscated).
        if h[0] == 0x2001, h[1] == 0 {
            return join(h[6] ^ 0xFFFF, h[7] ^ 0xFFFF)
        }
        return nil
    }

    // MARK: - Content blocking

    /// WebKit content rules that stop canvas pages (and JavaScript run through `canvas.eval`) from
    /// reaching private-network hosts with fetch/XHR/WebSocket/subresource loads, and from reading
    /// plain-http third-party endpoints whose names may resolve to LAN addresses. WebKit matches
    /// these against canonicalized URLs, so numeric host spellings are already dotted-decimal.
    public static func contentRuleListJSON(canvasHostURL: URL?) -> String {
        let prefix = "^[a-z][-+.a-z0-9]*://([^/]*@)?"
        var hostPatterns = [
            "0\\.", "10\\.", "127\\.", "169\\.254\\.", "192\\.168\\.", "192\\.0\\.0\\.", "198\\.1[89]\\.",
            "172\\.1[6-9]\\.", "172\\.2[0-9]\\.", "172\\.3[01]\\.",
            "100\\.6[4-9]\\.", "100\\.[7-9][0-9]\\.", "100\\.1[01][0-9]\\.", "100\\.12[0-7]\\.",
            "22[4-9]\\.", "2[3-5][0-9]\\.",
            // All IPv6 literals: canvas content has no need for them.
            "\\[",
            "localhost[.]?[:/]",
            // Single-label hosts (LAN DNS, mDNS, MagicDNS).
            "[^/:.@]+[.]?[:/]",
        ]
        for suffix in self.localDomainSuffixes {
            let escaped = suffix.replacingOccurrences(of: ".", with: "\\.")
            hostPatterns.append("[^/:]*\(escaped)[.]?[:/]")
        }
        var rules: [[String: Any]] = hostPatterns.map { pattern in
            ["trigger": ["url-filter": prefix + pattern], "action": ["type": "block"]]
        }
        rules.append([
            "trigger": ["url-filter": "^http://", "load-type": ["third-party"]],
            "action": ["type": "block"],
        ])
        rules.append([
            "trigger": ["url-filter": "^ws://", "load-type": ["third-party"]],
            "action": ["type": "block"],
        ])
        if let canvasHostURL,
           let components = URLComponents(url: canvasHostURL, resolvingAgainstBaseURL: false),
           let scheme = components.scheme?.lowercased(),
           scheme == "http" || scheme == "https",
           let rawHost = components.percentEncodedHost,
           self.parseHost(rawHost) != nil
        {
            let defaultPort = scheme == "https" ? 443 : 80
            let port = components.port.flatMap { $0 == defaultPort ? nil : $0 }
            let host = rawHost.lowercased()
            let escapedHost = NSRegularExpression.escapedPattern(for: host)
            let authority = escapedHost + (port.map { ":\($0)" } ?? "") + "/"
            let socketScheme = scheme == "https" ? "wss" : "ws"
            for exemptScheme in [scheme, socketScheme] {
                rules.append([
                    "trigger": ["url-filter": "^\(exemptScheme)://\(authority)"],
                    "action": ["type": "ignore-previous-rules"],
                ])
            }
        }
        guard let data = try? JSONSerialization.data(withJSONObject: rules, options: [.sortedKeys]),
              let json = String(data: data, encoding: .utf8)
        else {
            return "[]"
        }
        return json
    }

    // MARK: - Gateway canvas host

    private static func isGatewayCanvasURL(
        scheme: String,
        host: Host,
        port: Int?,
        path: String,
        canvasHostURL: URL) -> Bool
    {
        guard let base = URLComponents(url: canvasHostURL, resolvingAgainstBaseURL: false),
              let baseScheme = base.scheme?.lowercased(),
              baseScheme == scheme,
              let baseRawHost = base.percentEncodedHost,
              let baseHost = self.parseHost(baseRawHost),
              baseHost == host
        else {
            return false
        }
        let defaultPort = scheme == "https" ? 443 : 80
        guard (port ?? defaultPort) == (base.port ?? defaultPort) else { return false }
        // WebKit resolves dot segments (including %2e spellings); never trust a path that has them.
        let segments = path.split(separator: "/", omittingEmptySubsequences: false)
        if segments.contains(where: { $0 == "." || $0 == ".." || $0.lowercased().contains("%2e") }) {
            return false
        }
        return self.gatewayCanvasPathPrefixes.contains { prefix in
            path == prefix || path.hasPrefix(prefix + "/")
        }
    }
}
