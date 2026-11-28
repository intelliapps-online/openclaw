import SwiftUI

struct AgentDeepLinkPromptAlert: ViewModifier {
    @Environment(NodeAppModel.self) private var appModel: NodeAppModel

    private var isPresented: Binding<Bool> {
        Binding(
            get: { self.appModel.pendingAgentDeepLinkPrompt != nil },
            set: { _ in
                // Keep the pending prompt until an explicit button action; dismissal can race the handler.
            })
    }

    func body(content: Content) -> some View {
        content.alert(
            "Run OpenClaw agent?",
            isPresented: self.isPresented,
            presenting: self.appModel.pendingAgentDeepLinkPrompt)
        { prompt in
            Button("Cancel", role: .cancel) {
                self.appModel.declinePendingAgentDeepLink(promptID: prompt.id)
            }
            Button("Run") {
                self.appModel.acceptPendingAgentDeepLink(promptID: prompt.id)
            }
        } message: { prompt in
            Text(
                """
                A link asked OpenClaw to run the agent with this message:

                \(prompt.link.message)

                URL:
                \(prompt.urlPreview)
                """)
        }
    }
}

extension View {
    func agentDeepLinkPromptAlert() -> some View {
        self.modifier(AgentDeepLinkPromptAlert())
    }
}
