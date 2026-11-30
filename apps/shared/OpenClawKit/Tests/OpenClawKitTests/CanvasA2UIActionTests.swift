import OpenClawKit
import Foundation
import Testing

@Suite struct CanvasA2UIActionTests {
    @Test func sanitizeTagValueIsStable() {
        #expect(OpenClawCanvasA2UIAction.sanitizeTagValue("Hello World!") == "Hello_World_")
        #expect(OpenClawCanvasA2UIAction.sanitizeTagValue("  ") == "-")
        #expect(OpenClawCanvasA2UIAction.sanitizeTagValue("macOS 26.2") == "macOS_26.2")
    }

    @Test func extractActionNameAcceptsNameOrAction() {
        #expect(OpenClawCanvasA2UIAction.extractActionName(["name": "Hello"]) == "Hello")
        #expect(OpenClawCanvasA2UIAction.extractActionName(["action": "Wave"]) == "Wave")
        #expect(OpenClawCanvasA2UIAction.extractActionName(["name": "  ", "action": "Fallback"]) == "Fallback")
        #expect(OpenClawCanvasA2UIAction.extractActionName(["action": " "]) == nil)
    }

    @Test func formatAgentMessageIsTokenEfficientAndUnambiguous() {
        let messageContext = OpenClawCanvasA2UIAction.AgentMessageContext(
            actionName: "Get Weather",
            session: .init(key: "main", surfaceId: "main"),
            component: .init(id: "btnWeather", host: "Peter’s iPad", instanceId: "ipad16,6"),
            contextJSON: "{\"city\":\"Vienna\"}")
        let msg = OpenClawCanvasA2UIAction.formatAgentMessage(messageContext)

        #expect(msg.contains("CANVAS_A2UI "))
        #expect(msg.contains("action=Get_Weather"))
        #expect(msg.contains("session=main"))
        #expect(msg.contains("surface=main"))
        #expect(msg.contains("component=btnWeather"))
        #expect(msg.contains("host=Peter_s_iPad"))
        #expect(msg.contains("instance=ipad16_6 ctx={\"city\":\"Vienna\"}"))
        #expect(msg.hasSuffix(" default=update_canvas"))
    }

    @Test func canvasHostOriginRequiresAdvertisedSchemeHostAndPort() {
        let advertised = "http://gateway-host.example:18789"
        func accepts(_ raw: String, _ canvasHostUrl: String? = advertised) -> Bool {
            OpenClawCanvasA2UIAction.isCanvasHostURL(URL(string: raw)!, canvasHostUrl: canvasHostUrl)
        }

        #expect(accepts("http://gateway-host.example:18789/__openclaw__/a2ui/?platform=ios"))
        #expect(accepts("http://GATEWAY-HOST.example:18789/__openclaw__/canvas/"))
        #expect(!accepts("https://gateway-host.example:18789/"))
        #expect(!accepts("http://gateway-host.example:18790/"))
        #expect(!accepts("http://gateway-host.example/"))
        #expect(!accepts("http://other-host.example:18789/"))
        #expect(!accepts("http://192.168.1.50:18789/"))
        #expect(!accepts("http://printer:18789/"))
        #expect(!accepts("file:///tmp/index.html"))
        #expect(!accepts("http://gateway-host.example:18789/", nil))
        #expect(!accepts("http://gateway-host.example:18789/", "  "))

        #expect(accepts("https://node.tailnet.ts.net/__openclaw__/a2ui/", "https://node.tailnet.ts.net:443"))
        #expect(accepts("http://[fd00::1]:18789/", "http://[fd00::1]:18789"))
        #expect(OpenClawCanvasA2UIAction.isCanvasHostOrigin(
            scheme: "https",
            host: "node.tailnet.ts.net",
            port: 0,
            canvasHostUrl: "https://node.tailnet.ts.net:443"))
        #expect(OpenClawCanvasA2UIAction.isCanvasHostOrigin(
            scheme: "http",
            host: "[fd00::1]",
            port: 18789,
            canvasHostUrl: "http://[fd00::1]:18789"))
        #expect(!OpenClawCanvasA2UIAction.isCanvasHostOrigin(
            scheme: "https",
            host: "other-device.tailnet.ts.net",
            port: 0,
            canvasHostUrl: "https://node.tailnet.ts.net:443"))
    }
}
