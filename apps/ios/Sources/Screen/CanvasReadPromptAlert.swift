import SwiftUI

struct CanvasReadPromptAlert: ViewModifier {
    @Environment(NodeAppModel.self) private var appModel: NodeAppModel

    private var promptBinding: Binding<CanvasReadPrompt?> {
        Binding(
            get: { self.appModel.pendingCanvasReadPrompt },
            set: { _ in
                // Resolution happens only through the buttons; dismissal must not race them.
            })
    }

    func body(content: Content) -> some View {
        content.alert(item: self.promptBinding) { prompt in
            Alert(
                title: Text("Allow the agent to read this page?"),
                message: Text(Self.message(for: prompt)),
                primaryButton: .cancel(Text("Don't Allow")) {
                    self.appModel.resolveCanvasReadPrompt(id: prompt.id, allow: false)
                },
                secondaryButton: .destructive(Text("Allow")) {
                    self.appModel.resolveCanvasReadPrompt(id: prompt.id, allow: true)
                })
        }
    }

    private static func message(for prompt: CanvasReadPrompt) -> String {
        let verb = switch prompt.action {
        case .evalJS: "run JavaScript on and read"
        case .snapshot: "take a screenshot of"
        }
        return """
        The agent wants to \(verb) the canvas page at:
        \(prompt.origin)

        Pages on your local network can expose private information. Only allow this if you asked for it.
        """
    }
}

extension View {
    func canvasReadPromptAlert() -> some View {
        self.modifier(CanvasReadPromptAlert())
    }
}
