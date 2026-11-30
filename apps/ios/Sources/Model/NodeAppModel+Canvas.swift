import Foundation
import Network
import OpenClawKit
import os

struct CanvasReadPrompt: Identifiable, Equatable {
    enum Action: Equatable {
        case evalJS
        case snapshot
    }

    let id = UUID()
    let origin: String
    let action: Action
}

extension NodeAppModel {
    private static let canvasReadPromptTimeoutSeconds: UInt64 = 30

    func _test_resolveA2UIHostURL() async -> String? {
        await self.resolveA2UIHostURL()
    }

    func resolveA2UIHostURL() async -> String? {
        guard let base = await self.refreshTrustedCanvasHost() else { return nil }
        return base.appendingPathComponent("__openclaw__/a2ui/").absoluteString + "?platform=ios"
    }

    /// Trusts the canvas host the connected gateway advertises (never a loopback one) and returns it.
    @discardableResult
    func refreshTrustedCanvasHost() async -> URL? {
        let raw = await self.gatewaySession.currentCanvasHostUrl()
        let base = Self.canvasHostBaseURL(raw)
        self.screen.setTrustedCanvasHostURL(base)
        return base
    }

    private static func canvasHostBaseURL(_ raw: String?) -> URL? {
        let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !trimmed.isEmpty, let base = URL(string: trimmed) else { return nil }
        guard let scheme = base.scheme?.lowercased(), scheme == "http" || scheme == "https" else { return nil }
        guard let host = base.host, !Self.isLoopbackHost(host) else { return nil }
        return base
    }

    private static func isLoopbackHost(_ host: String) -> Bool {
        let normalized = host.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if normalized.isEmpty { return true }
        if normalized == "localhost" || normalized == "::1" || normalized == "0.0.0.0" {
            return true
        }
        if normalized == "127.0.0.1" || normalized.hasPrefix("127.") {
            return true
        }
        return false
    }

    // MARK: - Agent canvas navigation and reads

    func navigateCanvas(to url: String) async -> Bool {
        await self.refreshTrustedCanvasHost()
        return self.screen.navigate(to: url)
    }

    static func canvasURLBlockedResponse(_ req: BridgeInvokeRequest, url: String) -> BridgeInvokeResponse {
        let reason: String = {
            guard let parsed = URL(string: url.trimmingCharacters(in: .whitespacesAndNewlines)) else {
                return "invalid URL"
            }
            let verdict = OpenClawCanvasURLPolicy.evaluate(parsed)
            if case let .blocked(reason) = verdict { return reason }
            return "not allowed"
        }()
        return BridgeInvokeResponse(
            id: req.id,
            ok: false,
            error: OpenClawNodeError(
                code: .invalidRequest,
                message: "CANVAS_URL_BLOCKED: \(reason)"))
    }

    /// Returns the canvas document an agent read may run against. Bundled canvas pages and the
    /// gateway canvas host are readable; any other page needs the user's confirmation on this device,
    /// scoped to that exact document.
    func authorizeCanvasRead(action: CanvasReadPrompt.Action) async throws -> ScreenController.CanvasDocument {
        await self.refreshTrustedCanvasHost()
        guard await self.screen.prepareNetworkGuard() else {
            throw Self.canvasReadError("CANVAS_UNAVAILABLE: canvas network guard is not ready")
        }
        let document = self.screen.currentDocument()
        switch document.verdict {
        case .trustedCanvas:
            return document
        case let .blocked(reason):
            throw Self.canvasReadError("CANVAS_READ_BLOCKED: \(reason)")
        case .publicWeb:
            if self.screen.isReadApproved(for: document) {
                return document
            }
            let origin = Self.canvasOriginLabel(document.displayURL)
            let allowed = await self.requestCanvasReadApproval(origin: origin, action: action)
            guard allowed else {
                throw Self.canvasReadError("CANVAS_READ_DENIED: the user did not allow reading \(origin)")
            }
            guard self.screen.currentDocument() == document else {
                throw Self.canvasReadError("CANVAS_PAGE_CHANGED: canvas page changed while waiting for approval")
            }
            self.screen.approveReads(for: document)
            return document
        }
    }

    func requestCanvasReadApproval(origin: String, action: CanvasReadPrompt.Action) async -> Bool {
        guard self.pendingCanvasReadPrompt == nil, self.canvasReadPromptContinuation == nil else {
            return false
        }
        let prompt = CanvasReadPrompt(origin: origin, action: action)
        let timeout = Self.canvasReadPromptTimeoutSeconds
        return await withCheckedContinuation { cont in
            self.canvasReadPromptContinuation = cont
            self.pendingCanvasReadPrompt = prompt
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: timeout * 1_000_000_000)
                self?.resolveCanvasReadPrompt(id: prompt.id, allow: false)
            }
        }
    }

    func resolveCanvasReadPrompt(id: UUID, allow: Bool) {
        guard self.pendingCanvasReadPrompt?.id == id, let cont = self.canvasReadPromptContinuation else { return }
        self.pendingCanvasReadPrompt = nil
        self.canvasReadPromptContinuation = nil
        cont.resume(returning: allow)
    }

    private static func canvasOriginLabel(_ url: URL?) -> String {
        guard let url else { return "the current canvas page" }
        guard let scheme = url.scheme, let host = url.host else { return url.absoluteString }
        let port = url.port.map { ":\($0)" } ?? ""
        return "\(scheme)://\(host)\(port)"
    }

    private static func canvasReadError(_ message: String) -> NSError {
        NSError(domain: "Canvas", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }

    // MARK: - Auto A2UI

    func showA2UIOnConnectIfNeeded() async {
        guard let a2uiUrl = await self.resolveA2UIHostURL() else {
            await MainActor.run {
                self.lastAutoA2uiURL = nil
                self.screen.showDefaultCanvas()
            }
            return
        }
        let current = self.screen.urlString.trimmingCharacters(in: .whitespacesAndNewlines)
        if current.isEmpty || current == self.lastAutoA2uiURL {
            // Avoid navigating the WKWebView to an unreachable host: it leaves a persistent
            // "could not connect to the server" overlay even when the gateway is connected.
            if let url = URL(string: a2uiUrl),
               await Self.probeTCP(url: url, timeoutSeconds: 2.5)
            {
                self.screen.navigate(to: a2uiUrl)
                self.lastAutoA2uiURL = a2uiUrl
            } else {
                self.lastAutoA2uiURL = nil
                self.screen.showDefaultCanvas()
            }
        }
    }

    func showLocalCanvasOnDisconnect() {
        self.lastAutoA2uiURL = nil
        self.screen.setTrustedCanvasHostURL(nil)
        self.screen.showDefaultCanvas()
    }

    private static func probeTCP(url: URL, timeoutSeconds: Double) async -> Bool {
        guard let host = url.host, !host.isEmpty else { return false }
        let portInt = url.port ?? ((url.scheme ?? "").lowercased() == "wss" ? 443 : 80)
        return await TCPProbe.probe(
            host: host,
            port: portInt,
            timeoutSeconds: timeoutSeconds,
            queueLabel: "a2ui.preflight")
    }
}
