import Foundation
import OpenClawKit
import WebKit

@MainActor
enum CanvasNetworkGuard {
    static func compile(canvasHost: URL?) async -> WKContentRuleList? {
        let json = OpenClawCanvasURLPolicy.contentRuleListJSON(canvasHostURL: canvasHost)
        let identifier = "openclaw-canvas-network-guard-\(Self.stableHash(json))"
        let store: WKContentRuleListStore = WKContentRuleListStore.default()
        if let cached = try? await store.lookUpContentRuleList(forIdentifier: identifier) {
            return cached
        }
        do {
            return try await store.compileContentRuleList(
                forIdentifier: identifier,
                encodedContentRuleList: json)
        } catch {
            return nil
        }
    }

    private static func stableHash(_ text: String) -> String {
        // FNV-1a: identifiers only need to differ per rule set, and must be stable across launches.
        var hash: UInt64 = 0xCBF2_9CE4_8422_2325
        for byte in text.utf8 {
            hash ^= UInt64(byte)
            hash = hash &* 0x0000_0100_0000_01B3
        }
        return String(hash, radix: 16)
    }
}
