import AppKit
import WebKit

extension CanvasWindowController {
    // MARK: - WKNavigationDelegate

    @MainActor
    func webView(
        _: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void)
    {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        let scheme = url.scheme?.lowercased()

        // Deep links: allow local Canvas content to invoke the agent without bouncing through NSWorkspace.
        if scheme == "openclaw" {
            if let currentScheme = self.webView.url?.scheme,
               CanvasScheme.allSchemes.contains(currentScheme)
            {
                Task { await DeepLinkHandler.shared.handle(url: url) }
            } else {
                canvasWindowLogger
                    .debug("ignoring deep link from non-canvas page \(url.absoluteString, privacy: .public)")
            }
            decisionHandler(.cancel)
            return
        }

        // Private, loopback, and local-network pages (other than the gateway canvas host) never load,
        // whether an agent asked for them directly or a page/script redirected there.
        if scheme == "https" || scheme == "http" {
            guard !self.canvasVerdict(for: url).isBlocked else {
                decisionHandler(.cancel)
                return
            }
            if let frame = navigationAction.targetFrame, !frame.isMainFrame {
                self.didAllowSubframeNavigation(to: url)
            }
            decisionHandler(.allow)
            return
        }

        // Keep web content inside the panel when reasonable.
        // `about:blank` and friends are common internal navigations for WKWebView; never send them to NSWorkspace.
        if CanvasScheme.allSchemes.contains(scheme ?? "")
            || scheme == "about"
            || scheme == "blob"
            || scheme == "data"
            || scheme == "javascript"
        {
            decisionHandler(.allow)
            return
        }

        // Only open external URLs when there is a registered handler, otherwise macOS will show a confusing
        // "There is no application set to open the URL ..." alert (e.g. for about:blank).
        if let appURL = NSWorkspace.shared.urlForApplication(toOpen: url) {
            NSWorkspace.shared.open(
                [url],
                withApplicationAt: appURL,
                configuration: NSWorkspace.OpenConfiguration(),
                completionHandler: nil)
        } else {
            canvasWindowLogger.debug("no application to open url \(url.absoluteString, privacy: .public)")
        }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, didReceiveServerRedirectForProvisionalNavigation _: WKNavigation?) {
        if let url = webView.url, self.canvasVerdict(for: url).isBlocked {
            webView.stopLoading()
        }
    }

    func webView(_ webView: WKWebView, didCommit _: WKNavigation?) {
        self.didCommitMainFrameNavigation(url: webView.url)
        if let url = webView.url, self.canvasVerdict(for: url).isBlocked {
            webView.stopLoading()
            self.load(target: "/")
        }
    }

    func webView(_: WKWebView, didFinish _: WKNavigation?) {
        self.applyDebugStatusIfNeeded()
    }
}
