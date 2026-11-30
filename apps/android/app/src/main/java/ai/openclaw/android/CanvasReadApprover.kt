package ai.openclaw.android

import ai.openclaw.android.node.CanvasController
import androidx.activity.ComponentActivity
import androidx.appcompat.app.AlertDialog
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.coroutines.resume

class CanvasReadApprover(
  private val activity: ComponentActivity,
  private val timeoutMs: Long = 30_000,
) : CanvasController.ReadConfirmer {
  private val mutex = Mutex()

  override suspend fun confirm(origin: String, action: CanvasController.ReadAction): Boolean =
    mutex.withLock {
      withContext(Dispatchers.Main) {
        if (activity.isFinishing || activity.isDestroyed) return@withContext false
        withTimeoutOrNull(timeoutMs) {
          suspendCancellableCoroutine { cont ->
            val verb =
              when (action) {
                CanvasController.ReadAction.Eval -> "run JavaScript on and read"
                CanvasController.ReadAction.Snapshot -> "take a screenshot of"
              }
            val dialog =
              AlertDialog.Builder(activity)
                .setTitle("Allow the agent to read this page?")
                .setMessage(
                  "The agent wants to $verb the canvas page at:\n$origin\n\n" +
                    "Pages on your local network can expose private information. " +
                    "Only allow this if you asked for it.",
                )
                .setPositiveButton("Allow") { _, _ -> if (cont.isActive) cont.resume(true) }
                .setNegativeButton("Don't allow") { _, _ -> if (cont.isActive) cont.resume(false) }
                .setOnCancelListener { if (cont.isActive) cont.resume(false) }
                .create()
            cont.invokeOnCancellation { activity.runOnUiThread { dialog.dismiss() } }
            dialog.show()
          }
        } ?: false
      }
    }
}
