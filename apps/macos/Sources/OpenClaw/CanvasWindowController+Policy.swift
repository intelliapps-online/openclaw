import Foundation
import OpenClawKit
import WebKit

extension CanvasWindowController {
    /// Identity of the page an agent read (`canvas.eval` / `canvas.snapshot`) is authorized against.
    struct CanvasDocument: Equatable, Sendable {
        let generation: Int
        let committedURL: URL?
        let visibleURL: URL?
        let verdict: OpenClawCanvasURLPolicy.Verdict

        var displayURL: URL? {
            self.committedURL ?? self.visibleURL
        }
    }

    func setTrustedCanvasHostURL(_ url: URL?) {
        self.trustedCanvasHostURL = url
    }

    func canvasVerdict(for url: URL) -> OpenClawCanvasURLPolicy.Verdict {
        OpenClawCanvasURLPolicy.evaluate(
            url,
            canvasHostURL: self.trustedCanvasHostURL,
            trustedSchemes: Set(CanvasScheme.allSchemes))
    }

    // MARK: - Network guard

    private var networkGuardKey: String {
        self.trustedCanvasHostURL?.absoluteString ?? ""
    }

    /// Installs (or refreshes) the content rules that block private-network subresource loads.
    func prepareNetworkGuard() async -> Bool {
        let key = self.networkGuardKey
        if self.guardedHostKey == key { return true }
        let task: Task<Bool, Never>
        if let existing = self.networkGuardTask, self.networkGuardTaskKey == key {
            task = existing
        } else {
            let json = OpenClawCanvasURLPolicy.contentRuleListJSON(canvasHostURL: self.trustedCanvasHostURL)
            task = Task { @MainActor [weak self] in
                guard let list = await Self.compileContentRules(json) else { return false }
                guard let self, self.networkGuardKey == key else { return false }
                let contentController = self.webView.configuration.userContentController
                contentController.removeAllContentRuleLists()
                contentController.add(list)
                self.guardedHostKey = key
                return true
            }
            self.networkGuardTask = task
            self.networkGuardTaskKey = key
        }
        _ = await task.value
        if self.networkGuardTaskKey == key {
            self.networkGuardTask = nil
            self.networkGuardTaskKey = nil
        }
        return self.guardedHostKey == self.networkGuardKey
    }

    private static func compileContentRules(_ json: String) async -> WKContentRuleList? {
        // FNV-1a keeps identifiers stable across launches so compiled lists are reused.
        var hash: UInt64 = 0xCBF2_9CE4_8422_2325
        for byte in json.utf8 {
            hash ^= UInt64(byte)
            hash = hash &* 0x0000_0100_0000_01B3
        }
        let identifier = "openclaw-canvas-network-guard-\(String(hash, radix: 16))"
        let store: WKContentRuleListStore = WKContentRuleListStore.default()
        if let cached = try? await store.lookUpContentRuleList(forIdentifier: identifier) {
            return cached
        }
        return try? await store.compileContentRuleList(forIdentifier: identifier, encodedContentRuleList: json)
    }

    // MARK: - Document identity for agent reads

    func didCommitMainFrameNavigation(url: URL?) {
        self.committedURL = url
        self.committedDocumentHasUntrustedFrames = false
        self.documentGeneration += 1
    }

    func didAllowSubframeNavigation(to url: URL) {
        guard self.canvasVerdict(for: url) == .publicWeb else { return }
        guard !self.committedDocumentHasUntrustedFrames else { return }
        self.committedDocumentHasUntrustedFrames = true
        self.documentGeneration += 1
    }

    func currentDocument() -> CanvasDocument {
        let visibleURL = self.webView.url
        let committed = self.committedURL.map(self.canvasVerdict(for:)) ?? .trustedCanvas
        let visible = visibleURL.map(self.canvasVerdict(for:)) ?? .trustedCanvas
        let verdict: OpenClawCanvasURLPolicy.Verdict
        if committed.isBlocked {
            verdict = committed
        } else if visible.isBlocked {
            verdict = visible
        } else if committed == .trustedCanvas, visible == .trustedCanvas, !self.committedDocumentHasUntrustedFrames {
            verdict = .trustedCanvas
        } else {
            verdict = .publicWeb
        }
        return CanvasDocument(
            generation: self.documentGeneration,
            committedURL: self.committedURL,
            visibleURL: visibleURL,
            verdict: verdict)
    }

    func isReadApproved(for document: CanvasDocument) -> Bool {
        self.approvedReadDocument == document
    }

    func approveReads(for document: CanvasDocument) {
        self.approvedReadDocument = document
    }

    /// Runs agent JavaScript and returns its result only if the page is still the authorized one.
    func eval(javaScript: String, authorizedFor document: CanvasDocument) async throws -> String {
        try self.requireCurrentDocument(document)
        let result = try await self.eval(javaScript: javaScript)
        try self.requireCurrentDocument(document)
        return result
    }

    func snapshot(to outPath: String?, authorizedFor document: CanvasDocument) async throws -> String {
        try self.requireCurrentDocument(document)
        let path = try await self.snapshot(to: outPath)
        do {
            try self.requireCurrentDocument(document)
        } catch {
            try? FileManager().removeItem(atPath: path)
            throw error
        }
        return path
    }

    private func requireCurrentDocument(_ document: CanvasDocument) throws {
        guard self.currentDocument() == document else {
            throw NSError(domain: "Canvas", code: 40, userInfo: [
                NSLocalizedDescriptionKey: "CANVAS_PAGE_CHANGED: canvas page changed during the request",
            ])
        }
    }
}
