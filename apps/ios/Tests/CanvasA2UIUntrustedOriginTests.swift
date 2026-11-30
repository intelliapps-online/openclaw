import Testing
@testable import OpenClaw

/// Canvas actions must not be accepted from every private, link-local, CGNAT,
/// single-label, .local, or Tailscale-suffixed host. These expectations fail
/// while `isLocalNetworkCanvasURL` treats that shape as trusted.
@Suite struct CanvasA2UIUntrustedOriginTests {
    private let untrustedPages = [
        "http://10.1.2.3/attack",
        "http://10.255.255.255/",
        "http://x@192.168.4.4/a",
        "http://192.168.1.50/pwn.html",
        "http://172.16.0.1/",
        "http://172.31.255.254/admin",
        "http://169.254.10.10/",
        "http://100.64.0.1/",
        "http://100.127.255.254/canvas",
        "https://other-device.tailnet.ts.net/__openclaw__/a2ui/",
        "https://evil.com.ts.net/",
        "https://node.tailscale.net/",
        "http://printer/admin",
        "http://nas:8080/ui",
        "http://attacker.local/",
        "http://printer.local:631/",
    ]

    private let alreadyRejected = [
        "https://example.com/",
        "http://8.8.8.8/",
        "http://172.15.255.255/",
        "http://172.32.0.1/",
        "http://100.63.255.255/",
        "http://100.128.0.1/",
        "http://11.0.0.1/",
        "http://notts.net/",
        "https://evil.example/.ts.net",
    ]

    @Test @MainActor func broadLocalOriginsCannotSendCanvasActions() {
        let screen = ScreenController()
        for raw in self.untrustedPages {
            let url = URL(string: raw)!
            #expect(screen.isLocalNetworkCanvasURL(url) == false, "accepted \(raw)")
        }
    }

    @Test @MainActor func publicAndOutOfRangeOriginsStayRejected() {
        let screen = ScreenController()
        for raw in self.alreadyRejected {
            let url = URL(string: raw)!
            #expect(screen.isLocalNetworkCanvasURL(url) == false, "accepted \(raw)")
        }
    }
}
