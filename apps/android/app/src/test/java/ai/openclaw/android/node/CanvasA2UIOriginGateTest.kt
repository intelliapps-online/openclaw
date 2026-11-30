package ai.openclaw.android.node

import ai.openclaw.android.NodeRuntime
import ai.openclaw.android.gateway.GatewayEndpoint
import ai.openclaw.android.protocol.OpenClawCanvasCommand
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.AfterClass
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import android.os.Looper
import android.webkit.WebView

/**
 * The canvas bridge may forward an A2UI action into the main session only when the document that
 * invoked the bridge is the configured canvas host, or the app's own scaffold asset.
 *
 * The decision has to use the WebView URL from the first lookup. The controller's navigate target
 * and a later [WebView.getUrl] lookup are different values and must not be able to authorize the
 * action.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], shadows = [OriginGateShadowWebView::class])
class CanvasA2UIOriginGateTest {
  @Before
  fun setUp() {
    ensureRuntime()
    OriginGateShadowWebView.script = null
    OriginGateShadowWebView.lastLoadedUrl = null
    gateway.clearEvents()
  }

  @Test
  fun navigateAndPresentLoadArbitraryUrls() {
    val navigateUrl = "https://evil.example/from-navigate"
    val presentUrl = "https://evil.example/from-present"
    runBlocking {
      val navigate =
        dispatcher().handleInvoke(
          OpenClawCanvasCommand.Navigate.rawValue,
          """{"url":"$navigateUrl"}""",
        )
      assertTrue(navigate.ok)
      assertEquals(navigateUrl, OriginGateShadowWebView.lastLoadedUrl)
      val present =
        dispatcher().handleInvoke(
          OpenClawCanvasCommand.Present.rawValue,
          """{"url":"$presentUrl"}""",
        )
      assertTrue(present.ok)
      assertEquals(presentUrl, OriginGateShadowWebView.lastLoadedUrl)
    }
  }

  @Test
  fun untrustedDocumentDoesNotReachMainSessionWhenControllerTargetsCanvasHost() {
    runtime.canvas.navigate(CANVAS_PAGE)
    assertRejected(marker = "UNTRUSTED_DOCUMENT", documentUrl = EVIL_PAGE, laterUrl = EVIL_PAGE)
  }

  @Test
  fun laterTrustedLookupDoesNotAuthorizeTheUntrustedDocument() {
    runtime.canvas.navigate(CANVAS_PAGE)
    assertRejected(
      marker = "LATER_LOOKUP_MUST_NOT_AUTHORIZE",
      documentUrl = EVIL_PAGE,
      laterUrl = CANVAS_PAGE,
    )
  }

  @Test
  fun controllerTargetDoesNotAuthorizeADifferentDocument() {
    runtime.canvas.navigate(CANVAS_PAGE)
    assertRejected(
      marker = "CONTROLLER_URL_MUST_NOT_AUTHORIZE",
      documentUrl = "https://evil.example/still-showing",
      laterUrl = "https://evil.example/still-showing",
    )
  }

  @Test
  fun trustedDocumentReachesMainSessionWhenLaterLookupAndControllerChange() {
    runtime.canvas.navigate(EVIL_PAGE)
    val payload =
      assertAccepted(
        marker = "TRUSTED_DOCUMENT",
        documentUrl = CANVAS_PAGE,
        laterUrl = EVIL_PAGE,
      )
    assertEquals(MAIN_SESSION, payload.getString("sessionKey"))
    assertFalse(payload.getBoolean("deliver"))
    assertEquals("low", payload.getString("thinking"))
    val message = payload.getString("message")
    assertTrue(message.contains("CANVAS_A2UI"))
    assertTrue(message.contains("ctx="))
    assertTrue(message.contains("TRUSTED_DOCUMENT"))
    assertTrue(message.contains("session=$MAIN_SESSION"))
  }

  @Test
  fun canvasHostOriginAllowsAnyPathOnThatHost() {
    runtime.canvas.navigate(EVIL_PAGE)
    val payload =
      assertAccepted(
        marker = "CANVAS_HOST_OTHER_PATH",
        documentUrl = "$CANVAS_HOST/not-a2ui",
        laterUrl = EVIL_PAGE,
      )
    assertEquals(MAIN_SESSION, payload.getString("sessionKey"))
    assertTrue(payload.getString("message").contains("CANVAS_HOST_OTHER_PATH"))
  }

  @Test
  fun canvasHostComparisonIsAnOriginCheck() {
    runtime.canvas.navigate(EVIL_PAGE)
    assertAccepted(
      marker = "CANVAS_HOST_CASE",
      documentUrl = "http://Canvas.Test:18789/__openclaw__/a2ui/?platform=android",
      laterUrl = EVIL_PAGE,
    )
  }

  @Test
  fun lookalikeOriginsDoNotReachMainSession() {
    runtime.canvas.navigate(CANVAS_PAGE)
    val lookalikes =
      listOf(
        "https://evil.example/pwn",
        "http://evil.example/pwn",
        "http://canvas.test:18790/__openclaw__/a2ui/",
        "https://canvas.test:18789/__openclaw__/a2ui/",
        "http://canvas.test/",
        "http://canvas.test.evil.example:18789/__openclaw__/a2ui/",
        "http://evilcanvas.test:18789/__openclaw__/a2ui/",
        "http://notcanvas.test:18789/",
        "http://evil.example/__openclaw__/a2ui/?next=http://canvas.test:18789",
        "http://canvas.test:18789.evil.example/",
        "http://canvas.test:18789@evil.example/",
        "javascript:alert(1)",
        "data:text/html,hi",
        "about:blank",
        "blob:http://canvas.test:18789/uuid",
        "content://ai.openclaw.android/evil",
      )
    lookalikes.forEachIndexed { index, url ->
      assertRejected(
        marker = "LOOKALIKE_$index",
        documentUrl = url,
        laterUrl = CANVAS_PAGE,
      )
    }
  }

  @Test
  fun arbitraryFileUrlsDoNotReachMainSession() {
    runtime.canvas.navigate(CANVAS_PAGE)
    val files =
      listOf(
        "file:///sdcard/evil.html",
        "file:///android_asset/evil.html",
        "file:///android_asset/CanvasScaffold/other.html",
        "file:///android_asset/CanvasScaffold/scaffold.html/../../evil.html",
        "file:///android_asset/CanvasScaffold/scaffold.html.evil",
      )
    files.forEachIndexed { index, url ->
      assertRejected(
        marker = "FILE_$index",
        documentUrl = url,
        laterUrl = SCAFFOLD,
      )
    }
  }

  @Test
  fun scaffoldAssetReachesMainSessionWhenLaterLookupIsUntrusted() {
    runtime.canvas.navigate(EVIL_PAGE)
    val payload =
      assertAccepted(
        marker = "SCAFFOLD_ASSET",
        documentUrl = SCAFFOLD,
        laterUrl = "file:///sdcard/evil.html",
      )
    assertTrue(payload.getString("message").contains("SCAFFOLD_ASSET"))
    assertEquals(MAIN_SESSION, payload.getString("sessionKey"))
    assertFalse(payload.getBoolean("deliver"))
  }

  @Test
  fun nullDocumentUrlDoesNotReachMainSession() {
    runtime.canvas.navigate(CANVAS_PAGE)
    assertRejected(marker = "NULL_DOCUMENT", documentUrl = null, laterUrl = CANVAS_PAGE)
  }

  @Test
  fun trustedActionDoesNotAuthorizeAFollowingUntrustedAction() {
    runtime.canvas.navigate(EVIL_PAGE)
    assertAccepted(
      marker = "FIRST_TRUSTED",
      documentUrl = CANVAS_PAGE,
      laterUrl = EVIL_PAGE,
    )
    runtime.canvas.navigate(CANVAS_PAGE)
    assertRejected(
      marker = "SECOND_UNTRUSTED",
      documentUrl = EVIL_PAGE,
      laterUrl = CANVAS_PAGE,
    )
    assertTrue(requestsContaining("FIRST_TRUSTED").isNotEmpty())
    assertTrue(requestsContaining("SECOND_UNTRUSTED").isEmpty())
  }

  private fun assertRejected(marker: String, documentUrl: String?, laterUrl: String?) {
    gateway.clearEvents()
    post(marker, documentUrl, laterUrl)
    assertFalse(
      "agent.request for $marker was sent from $documentUrl",
      awaitMarker(marker, timeoutMs = 1_500),
    )
  }

  private fun assertAccepted(marker: String, documentUrl: String, laterUrl: String): JSONObject {
    gateway.clearEvents()
    post(marker, documentUrl, laterUrl)
    assertTrue(
      "agent.request for $marker was not sent from $documentUrl",
      awaitMarker(marker, timeoutMs = 4_000),
    )
    val match = requestsContaining(marker).single()
    assertEquals("agent.request", match.getString("event"))
    return match.getJSONObject("payload")
  }

  private fun post(marker: String, documentUrl: String?, laterUrl: String?) {
    val script = OriginGateShadowWebView.Script()
    script.firstUrl = documentUrl
    script.laterUrl = laterUrl
    script.releaseLater.countDown()
    OriginGateShadowWebView.script = script
    runtime.handleCanvasA2UIActionFromWebView(actionPayload(marker))
  }

  private fun actionPayload(marker: String): String {
    return """{"userAction":{"id":"act-$marker","name":"tap","surfaceId":"main","sourceComponentId":"btn","context":{"instructions":"$marker"}}}"""
  }

  private fun awaitMarker(marker: String, timeoutMs: Long): Boolean {
    val start = System.currentTimeMillis()
    while (System.currentTimeMillis() - start < timeoutMs) {
      Shadows.shadowOf(Looper.getMainLooper()).idle()
      if (requestsContaining(marker).isNotEmpty()) return true
      Thread.sleep(20)
    }
    Shadows.shadowOf(Looper.getMainLooper()).idle()
    return requestsContaining(marker).isNotEmpty()
  }

  private fun requestsContaining(marker: String): List<JSONObject> {
    return gateway.agentRequests().filter { request ->
      val payload = request.optJSONObject("payload")
      payload?.optString("message")?.contains(marker) == true
    }
  }

  private fun dispatcher(): InvokeDispatcher {
    val field = NodeRuntime::class.java.getDeclaredField("invokeDispatcher")
    field.isAccessible = true
    return field.get(runtime) as InvokeDispatcher
  }

  companion object {
    private const val CANVAS_HOST = "http://canvas.test:18789"
    private const val CANVAS_PAGE = "$CANVAS_HOST/__openclaw__/a2ui/?platform=android"
    private const val EVIL_PAGE = "https://evil.example/pwn"
    private const val SCAFFOLD = "file:///android_asset/CanvasScaffold/scaffold.html"
    private const val MAIN_SESSION = "agent:main:main"

    private lateinit var gateway: FakeNodeGateway
    private lateinit var runtime: NodeRuntime

    private fun ensureRuntime() {
      if (::runtime.isInitialized) return
      AndroidKeyStoreProvider.install()
      gateway = FakeNodeGateway(canvasHostUrl = CANVAS_HOST, mainSessionKey = MAIN_SESSION)
      val context = RuntimeEnvironment.getApplication()
      runtime = NodeRuntime(context)
      val webView = WebView(context)
      runtime.canvas.attach(webView)
      runtime.setForeground(true)
      runtime.setManualTls(false)
      runtime.connect(GatewayEndpoint.manual(host = "localhost", port = gateway.port))
      val connected =
        waitUntil(timeoutMs = 20_000) {
          runtime.statusText.value == "Connected" && runtime.mainSessionKey.value == MAIN_SESSION
        }
      check(connected) {
        "node did not connect (status=${runtime.statusText.value}, session=${runtime.mainSessionKey.value})"
      }
    }

    private fun waitUntil(timeoutMs: Long, predicate: () -> Boolean): Boolean {
      val start = System.currentTimeMillis()
      while (System.currentTimeMillis() - start < timeoutMs) {
        Shadows.shadowOf(Looper.getMainLooper()).idle()
        if (predicate()) return true
        Thread.sleep(25)
      }
      return predicate()
    }

    @AfterClass
    @JvmStatic
    fun tearDownAll() {
      if (::runtime.isInitialized) {
        runtime.disconnect()
      }
      if (::gateway.isInitialized) {
        gateway.close()
      }
    }
  }
}
