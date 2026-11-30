import Testing
import WebKit
@testable import OpenClaw

@MainActor
private func mountScreen(_ screen: ScreenController) throws -> (ScreenWebViewCoordinator, WKWebView) {
    let coordinator = ScreenWebViewCoordinator(controller: screen)
    _ = coordinator.makeContainerView()
    let webView = try #require(coordinator.managedWebView)
    return (coordinator, webView)
}

@Suite struct ScreenControllerTests {
    @Test @MainActor func canvasModeConfiguresWebViewForTouch() throws {
        let screen = ScreenController()
        let (coordinator, webView) = try mountScreen(screen)
        defer { coordinator.teardown() }

        #expect(webView.isOpaque == true)
        #expect(webView.backgroundColor == .black)

        let scrollView = webView.scrollView
        #expect(scrollView.backgroundColor == .black)
        #expect(scrollView.contentInsetAdjustmentBehavior == .never)
        #expect(scrollView.isScrollEnabled == false)
        #expect(scrollView.bounces == false)
    }

    @Test @MainActor func navigateEnablesScrollForWebPages() throws {
        let screen = ScreenController()
        let (coordinator, webView) = try mountScreen(screen)
        defer { coordinator.teardown() }

        screen.navigate(to: "https://example.com")

        let scrollView = webView.scrollView
        #expect(scrollView.isScrollEnabled == true)
        #expect(scrollView.bounces == true)
    }

    @Test @MainActor func navigateSlashShowsDefaultCanvas() {
        let screen = ScreenController()
        screen.navigate(to: "/")

        #expect(screen.urlString.isEmpty)
    }

    @Test @MainActor func evalExecutesJavaScript() async throws {
        let screen = ScreenController()
        let (coordinator, _) = try mountScreen(screen)
        defer { coordinator.teardown() }

        let deadline = ContinuousClock().now.advanced(by: .seconds(3))

        while true {
            do {
                let result = try await screen.eval(javaScript: "1+1")
                #expect(result == "2")
                return
            } catch {
                if ContinuousClock().now >= deadline {
                    throw error
                }
                try? await Task.sleep(nanoseconds: 100_000_000)
            }
        }
    }

    @Test @MainActor func onlyAdvertisedCanvasHostIsTrusted() {
        let screen = ScreenController()
        #expect(screen.isLocalNetworkCanvasURL(URL(string: "http://192.168.0.10:18789/")!) == false)

        screen.trustedCanvasHostUrl = "http://192.168.0.10:18789"
        #expect(screen.isLocalNetworkCanvasURL(
            URL(string: "http://192.168.0.10:18789/__openclaw__/a2ui/?platform=ios")!) == true)
        #expect(screen.isLocalNetworkCanvasURL(URL(string: "http://192.168.0.10:8080/")!) == false)
        #expect(screen.isLocalNetworkCanvasURL(URL(string: "http://192.168.0.11:18789/")!) == false)
        #expect(screen.isLocalNetworkCanvasURL(URL(string: "http://10.0.0.10:18789/")!) == false)
        #expect(screen.isLocalNetworkCanvasURL(URL(string: "http://localhost:18789/")!) == false)
        #expect(screen.isLocalNetworkCanvasURL(URL(string: "http://openclaw.local:18789/")!) == false)
        #expect(screen.isLocalNetworkCanvasURL(URL(string: "http://gateway-host:18789/")!) == false)
        #expect(screen.isLocalNetworkCanvasURL(URL(string: "https://gateway-host.ts.net/")!) == false)
        #expect(screen.isLocalNetworkCanvasURL(URL(string: "https://example.com/")!) == false)

        screen.trustedCanvasHostUrl = "https://gateway-host.tailnet.ts.net"
        #expect(screen.isLocalNetworkCanvasURL(URL(string: "https://gateway-host.tailnet.ts.net/")!) == true)
        #expect(screen.isLocalNetworkCanvasURL(URL(string: "https://other-device.tailnet.ts.net/")!) == false)

        screen.trustedCanvasHostUrl = nil
        #expect(screen.isLocalNetworkCanvasURL(URL(string: "https://gateway-host.tailnet.ts.net/")!) == false)
    }

    @Test func parseA2UIActionBodyAcceptsJSONString() throws {
        let body = ScreenController.parseA2UIActionBody("{\"userAction\":{\"name\":\"hello\"}}")
        let userAction = try #require(body?["userAction"] as? [String: Any])
        #expect(userAction["name"] as? String == "hello")
    }
}
