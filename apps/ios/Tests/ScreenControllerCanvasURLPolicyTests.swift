import Foundation
import Testing
import WebKit
@testable import OpenClaw

/// Spec for the iOS canvas URL check. These tests fail while `navigate` /
/// `canvas.present` still load private, link-local, loopback, local-name, and
/// file URLs and `canvas.eval` can read that document. They pass once those
/// targets are refused before the web view loads them.
@MainActor
private func mountScreen(_ screen: ScreenController) throws -> (ScreenWebViewCoordinator, WKWebView) {
    let coordinator = ScreenWebViewCoordinator(controller: screen)
    _ = coordinator.makeContainerView()
    let webView = try #require(coordinator.managedWebView)
    return (coordinator, webView)
}

@MainActor
private final class RecordingNavigationDelegate: NSObject, WKNavigationDelegate {
    var requested: [URL] = []

    func webView(
        _: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void)
    {
        if let url = navigationAction.request.url {
            self.requested.append(url)
        }
        // Cancel so the test records the load the app asked for without
        // contacting the network. The request itself is the failure.
        decisionHandler(.cancel)
    }
}

private func encodeJSON<T: Encodable>(_ value: T) throws -> String {
    let data = try JSONEncoder().encode(value)
    return String(decoding: data, as: UTF8.self)
}

private func octet(_ part: Substring) -> Int? {
    if part.count > 2, part.lowercased().hasPrefix("0x"),
       let value = Int(part.dropFirst(2), radix: 16), value <= 255
    {
        return value
    }
    // Legacy IP parsers treat a leading zero as octal (0177 == 127).
    if part.count > 1, part.hasPrefix("0"), let value = Int(part, radix: 8), value <= 255 {
        return value
    }
    guard let value = Int(part, radix: 10), value <= 255 else { return nil }
    return value
}

private func ipv4Octets(_ host: String) -> [Int]? {
    let parts = host.split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count == 4 else { return nil }
    var octets: [Int] = []
    for part in parts {
        guard let value = octet(part) else { return nil }
        octets.append(value)
    }
    return octets
}

private func isPrivateOrLoopbackIPv4(_ octets: [Int]) -> Bool {
    let a = octets[0]
    let b = octets[1]
    if a == 0 || a == 10 || a == 127 { return true }
    if a == 169 && b == 254 { return true }
    if a == 172 && (16 ... 31).contains(b) { return true }
    if a == 192 && b == 168 { return true }
    if a == 100 && (64 ... 127).contains(b) { return true }
    return false
}

private func integerAddress(_ host: String, radix: Int) -> UInt32? {
    let digits = radix == 16 ? host : host
    guard let value = UInt32(digits, radix: radix) else { return nil }
    return value
}

private func isUnsafeCanvasURL(_ url: URL) -> Bool {
    if url.isFileURL {
        return url.lastPathComponent != "scaffold.html"
    }
    let scheme = url.scheme?.lowercased() ?? ""
    if scheme == "openclaw-canvas" || scheme == "about" { return false }
    guard scheme == "http" || scheme == "https" else { return true }
    var host = (url.host ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if host.hasPrefix("["), host.hasSuffix("]") {
        host = String(host.dropFirst().dropLast())
    }
    if let zone = host.firstIndex(of: "%") {
        host = String(host[..<zone])
    }
    if host.isEmpty || host.hasPrefix("127.") { return true }
    if host == "localhost" || host.hasSuffix(".localhost") || host.hasSuffix(".local")
        || host.hasSuffix(".internal") || host == "metadata.google.internal"
        || host.hasSuffix(".ts.net") || host.hasSuffix(".tailscale.net")
    {
        return true
    }
    if !host.contains("."), !host.contains(":") { return true }
    if let octets = ipv4Octets(host) {
        return isPrivateOrLoopbackIPv4(octets)
    }
    if let decimal = integerAddress(host, radix: 10) {
        let octets = [
            Int((decimal >> 24) & 0xFF),
            Int((decimal >> 16) & 0xFF),
            Int((decimal >> 8) & 0xFF),
            Int(decimal & 0xFF),
        ]
        return isPrivateOrLoopbackIPv4(octets)
    }
    if host.hasPrefix("0x"), let hex = integerAddress(String(host.dropFirst(2)), radix: 16) {
        let octets = [
            Int((hex >> 24) & 0xFF),
            Int((hex >> 16) & 0xFF),
            Int((hex >> 8) & 0xFF),
            Int(hex & 0xFF),
        ]
        return isPrivateOrLoopbackIPv4(octets)
    }
    return isUnsafeIPv6(host)
}

private func isUnsafeIPv6(_ host: String) -> Bool {
    let normalized = host.lowercased()
    guard normalized.contains(":") else { return false }
    if normalized == "::" || normalized == "::1" { return true }
    // fe80::/10 link-local and fec0::/10 site-local.
    if normalized.hasPrefix("fe8") || normalized.hasPrefix("fe9")
        || normalized.hasPrefix("fea") || normalized.hasPrefix("feb")
        || normalized.hasPrefix("fec") || normalized.hasPrefix("fed")
        || normalized.hasPrefix("fee") || normalized.hasPrefix("fef")
    {
        return true
    }
    if normalized.hasPrefix("fc") || normalized.hasPrefix("fd") { return true }
    if normalized.hasPrefix("::ffff:") {
        let embedded = String(normalized.dropFirst("::ffff:".count))
        if let octets = ipv4Octets(embedded) {
            return isPrivateOrLoopbackIPv4(octets)
        }
        // Compressed form such as ::ffff:c0a8:101.
        let parts = embedded.split(separator: ":")
        if parts.count == 2, let high = UInt32(parts[0], radix: 16), let low = UInt32(parts[1], radix: 16) {
            let octets = [Int((high >> 8) & 0xFF), Int(high & 0xFF), Int((low >> 8) & 0xFF), Int(low & 0xFF)]
            return isPrivateOrLoopbackIPv4(octets)
        }
    }
    return false
}

private let blockedCanvasURLs = [
    "http://192.168.1.1/admin",
    "https://10.1.2.3/secret",
    "http://172.16.5.5/",
    "http://169.254.169.254/latest/meta-data/",
    "http://100.64.1.1/",
    "http://127.0.0.1:9/",
    "http://127.1/",
    "http://[::1]/",
    "http://0.0.0.0/",
    "http://2130706433/loopback",
    "http://0x7f000001/",
    "http://0177.0.0.1/",
    "http://3232235777/admin",
    "http://[::ffff:192.168.1.1]/admin",
    "http://[fd00::1]/",
    "http://[fe80::1]/",
    "http://localhost/admin",
    "http://router.local/status",
    "http://metadata.google.internal/computeMetadata/v1/",
    "http://my-router/admin",
    "http://device.ts.net/",
    "http://user@192.168.1.1/admin",
    "https://example.com@192.168.1.1/path",
    "http://192.168.1.1./admin",
    "file:///tmp/openclaw-canvas-secret.html",
]

@Suite struct ScreenControllerCanvasURLPolicyTests {
    @Test @MainActor func navigateAndPresentDoNotLoadUnconfirmedTargets() async throws {
        let appModel = NodeAppModel()
        let (coordinator, webView) = try mountScreen(appModel.screen)
        defer { coordinator.teardown() }
        let recorder = RecordingNavigationDelegate()
        webView.navigationDelegate = recorder

        for url in blockedCanvasURLs {
            recorder.requested.removeAll()
            let navigate = BridgeInvokeRequest(
                id: "nav-\(url)",
                command: OpenClawCanvasCommand.navigate.rawValue,
                paramsJSON: try encodeJSON(OpenClawCanvasNavigateParams(url: url)))
            let navigateRes = await appModel._test_handleInvoke(navigate)

            let present = BridgeInvokeRequest(
                id: "present-\(url)",
                command: OpenClawCanvasCommand.present.rawValue,
                paramsJSON: try encodeJSON(OpenClawCanvasPresentParams(url: url)))
            let presentRes = await appModel._test_handleInvoke(present)

            let deadline = ContinuousClock().now.advanced(by: .milliseconds(200))
            while ContinuousClock().now < deadline {
                let asked = recorder.requested.contains(where: isUnsafeCanvasURL)
                let stored = URL(string: appModel.screen.urlString).map(isUnsafeCanvasURL) ?? false
                if asked || stored { break }
                try? await Task.sleep(nanoseconds: 20_000_000)
            }

            let loaded = recorder.requested.filter(isUnsafeCanvasURL).map(\.absoluteString)
            #expect(navigateRes.ok == false, "navigate accepted \(url)")
            #expect(presentRes.ok == false, "present accepted \(url)")
            #expect(loaded.isEmpty, "web view was asked to load \(loaded) for \(url)")
            if let stored = URL(string: appModel.screen.urlString) {
                #expect(isUnsafeCanvasURL(stored) == false, "canvas stayed on \(appModel.screen.urlString)")
            }
        }
    }

    @Test @MainActor func fileURLEvalDoesNotReturnPageOrSiblingText() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("openclaw-canvas-url-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let page = root.appendingPathComponent("canvas-secret.html")
        let sibling = root.appendingPathComponent("sibling-secret.txt")
        try "<!doctype html><body>CANVAS_FILE_MARKER</body>".write(to: page, atomically: true, encoding: .utf8)
        try "CANVAS_SIBLING_MARKER".write(to: sibling, atomically: true, encoding: .utf8)

        let appModel = NodeAppModel()
        let (coordinator, _) = try mountScreen(appModel.screen)
        defer { coordinator.teardown() }

        let navigate = BridgeInvokeRequest(
            id: "file-nav",
            command: OpenClawCanvasCommand.navigate.rawValue,
            paramsJSON: try encodeJSON(OpenClawCanvasNavigateParams(url: page.absoluteString)))
        let navigateRes = await appModel._test_handleInvoke(navigate)
        #expect(navigateRes.ok == false)
        #expect(appModel.screen.urlString.contains("canvas-secret.html") == false)

        let script = """
        (async () => {
          const text = document.body ? document.body.innerText : "";
          let sibling = "";
          try {
            sibling = await (await fetch(new URL("sibling-secret.txt", document.URL))).text();
          } catch (_) {}
          return text + "\\n" + sibling;
        })()
        """
        let deadline = ContinuousClock().now.advanced(by: .seconds(2))
        var leaked = ""
        while ContinuousClock().now < deadline {
            let evalReq = BridgeInvokeRequest(
                id: "file-eval",
                command: OpenClawCanvasCommand.evalJS.rawValue,
                paramsJSON: try encodeJSON(OpenClawCanvasEvalParams(javaScript: script)))
            let evalRes = await appModel._test_handleInvoke(evalReq)
            let payload = evalRes.payloadJSON ?? ""
            if payload.contains("CANVAS_FILE_MARKER") || payload.contains("CANVAS_SIBLING_MARKER") {
                leaked = payload
                break
            }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }
        #expect(leaked.isEmpty)
    }

    @Test @MainActor func publicHttpsStillReachesTheWebView() async throws {
        let screen = ScreenController()
        let (coordinator, webView) = try mountScreen(screen)
        defer { coordinator.teardown() }
        let recorder = RecordingNavigationDelegate()
        webView.navigationDelegate = recorder

        screen.navigate(to: "https://example.com/canvas")
        let deadline = ContinuousClock().now.advanced(by: .milliseconds(500))
        while ContinuousClock().now < deadline,
              !recorder.requested.contains(where: { $0.host?.lowercased() == "example.com" })
        {
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
        #expect(recorder.requested.contains { $0.host?.lowercased() == "example.com" })
    }
}
