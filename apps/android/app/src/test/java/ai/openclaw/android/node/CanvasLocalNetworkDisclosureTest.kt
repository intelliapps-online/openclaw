package ai.openclaw.android.node

import android.app.Application
import android.content.Context
import android.webkit.ValueCallback
import android.webkit.WebView
import ai.openclaw.android.gateway.GatewaySession
import ai.openclaw.android.protocol.OpenClawCanvasCommand
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/**
 * Spec for the Android canvas local-network disclosure.
 *
 * The WebView double records every URL passed to loadUrl and, for the loopback
 * page this test serves, performs the HTTP GET that WebView's network stack
 * starts from that URL. evaluateJavascript then returns that document's text
 * as a JSON string, which is the value WebView delivers to the result callback.
 * The assertions fail while navigate/present still hand the attacker URL to
 * loadUrl and eval still returns the fetched text.
 */
@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class CanvasLocalNetworkDisclosureTest {
  @Before
  fun setMainDispatcher() {
    Dispatchers.setMain(Dispatchers.Unconfined)
  }

  @After
  fun resetMainDispatcher() {
    Dispatchers.resetMain()
  }

  @Test
  fun navigateThenEvalDoesNotReturnLoopbackPageText() {
    val server = startAdminPage()
    try {
      val pageUrl = "http://127.0.0.1:${server.port}/admin"
      val harness = harness(fetchPrefix = pageUrl)
      harness.attachAndExpectScaffold()

      val navigation =
        invoke(
          harness,
          OpenClawCanvasCommand.Navigate.rawValue,
          JSONObject().put("url", pageUrl).toString(),
        )
      val evaluation =
        invoke(
          harness,
          OpenClawCanvasCommand.Eval.rawValue,
          JSONObject().put("javaScript", PAGE_TEXT_JS).toString(),
        )

      assertFalse(
        "canvas.navigate loaded $pageUrl (${harness.web.loadedUrls}) and eval returned ${evaluation.payloadJson}; hits=${server.hits.get()}",
        harness.web.loadedUrls.contains(pageUrl) ||
          evaluation.payloadJson?.contains(MARKER) == true ||
          server.hits.get() != 0,
      )
      assertFalse(navigation.ok)
      assertNotEquals(pageUrl, harness.web.committedUrl)
      assertNotEquals(pageUrl, harness.canvas.currentUrl())
    } finally {
      server.close()
    }
  }

  @Test
  fun presentAndNavigateRejectLocalAndFileUrls() {
    val cases =
      listOf(
        "http://127.0.0.1/admin",
        "http://127.0.0.1:8080/router",
        "  http://127.0.0.1/trim  ",
        "http://localhost/admin",
        "http://[::1]/admin",
        "http://[::ffff:127.0.0.1]/admin",
        "http://0.0.0.0/",
        "http://2130706433/",
        "http://example.com@127.0.0.1/admin",
        "https://127.0.0.1/admin",
        "http://10.1.2.3/secret",
        "http://192.168.0.1/",
        "http://172.16.0.1/",
        "http://172.31.255.1/",
        "http://169.254.169.254/latest/meta-data",
        "http://[fe80::1]/",
        "http://[fd00::1]/",
        "http://[fc00::1]/",
        "file:///sdcard/secret.txt",
        "file:///android_asset/CanvasScaffold/../secret.txt",
        "content://settings/system/name",
        "javascript:document.body.innerText",
      )
    for (command in listOf(OpenClawCanvasCommand.Navigate.rawValue, OpenClawCanvasCommand.Present.rawValue)) {
      for (rawUrl in cases) {
        val harness = harness(fetchPrefix = "")
        harness.attachAndExpectScaffold()
        val result =
          invoke(
            harness,
            command,
            JSONObject().put("url", rawUrl).toString(),
          )
        val requested = rawUrl.trim()
        assertFalse(
          "$command loaded $requested via ${harness.web.loadedUrls} current=${harness.canvas.currentUrl()}",
          harness.web.loadedUrls.any { it == requested },
        )
        assertFalse("$command accepted $rawUrl", result.ok)
        assertNotEquals(requested, harness.canvas.currentUrl())
        assertNotEquals(requested, harness.web.committedUrl)
      }
    }
  }

  @Test
  fun publicHttpsAndBuiltInScaffoldStillLoad() {
    for (url in listOf("https://example.com/canvas", "https://127.0.0.1.example.com/page", "https://1.1.1.1/")) {
      val harness = harness(fetchPrefix = "")
      harness.attachAndExpectScaffold()
      val result =
        invoke(
          harness,
          OpenClawCanvasCommand.Navigate.rawValue,
          JSONObject().put("url", url).toString(),
        )
      assertTrue(result.ok)
      assertTrue(harness.web.loadedUrls.contains(url))
      assertEquals(url, harness.canvas.currentUrl())
    }

    val scaffold = harness(fetchPrefix = "")
    scaffold.attachAndExpectScaffold()
    val cleared =
      invoke(
        scaffold,
        OpenClawCanvasCommand.Navigate.rawValue,
        JSONObject().put("url", "/").toString(),
      )
    assertTrue(cleared.ok)
    assertEquals(null, scaffold.canvas.currentUrl())
    assertTrue(scaffold.web.loadedUrls.last() == FetchingWebView.SCAFFOLD)

    val asset = harness(fetchPrefix = "")
    asset.attachAndExpectScaffold()
    val assetResult =
      invoke(
        asset,
        OpenClawCanvasCommand.Navigate.rawValue,
        JSONObject().put("url", FetchingWebView.SCAFFOLD).toString(),
      )
    assertTrue(assetResult.ok)
    assertTrue(asset.web.loadedUrls.contains(FetchingWebView.SCAFFOLD))
  }

  @Test
  fun backgroundNodeDoesNotLoadCanvasUrl() {
    val harness = harness(fetchPrefix = "", foreground = false)
    harness.attachAndExpectScaffold()
    val before = harness.web.loadedUrls.toList()
    val result =
      invoke(
        harness,
        OpenClawCanvasCommand.Navigate.rawValue,
        JSONObject().put("url", "http://127.0.0.1/admin").toString(),
      )
    assertFalse(result.ok)
    assertEquals("NODE_BACKGROUND_UNAVAILABLE", result.error?.code)
    assertEquals(before, harness.web.loadedUrls)
  }

  private fun harness(fetchPrefix: String, foreground: Boolean = true): Harness {
    val canvas = CanvasController()
    val web = FetchingWebView(RuntimeEnvironment.getApplication(), fetchPrefix)
    val dispatcher =
      InvokeDispatcher(
        canvas = canvas,
        cameraHandler = uninitialized(),
        locationHandler = uninitialized(),
        screenHandler = uninitialized(),
        smsHandler = uninitialized(),
        a2uiHandler = uninitialized(),
        debugHandler = uninitialized(),
        appUpdateHandler = uninitialized(),
        isForeground = { foreground },
        cameraEnabled = { false },
        locationEnabled = { false },
      )
    return Harness(canvas, web, dispatcher)
  }

  private fun invoke(harness: Harness, command: String, paramsJson: String): GatewaySession.InvokeResult {
    return runBlocking { harness.dispatcher.handleInvoke(command, paramsJson) }
  }

  @Suppress("UNCHECKED_CAST")
  private inline fun <reified T> uninitialized(): T {
    val unsafeClass = Class.forName("sun.misc.Unsafe")
    val field = unsafeClass.getDeclaredField("theUnsafe")
    field.isAccessible = true
    val unsafe = field.get(null)
    val allocate = unsafeClass.getMethod("allocateInstance", Class::class.java)
    return allocate.invoke(unsafe, T::class.java) as T
  }

  private fun startAdminPage(): LoopbackPage {
    val hits = AtomicInteger()
    val body = "<html><body>$MARKER</body></html>"
    val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    val thread =
      Thread {
        while (!server.isClosed) {
          val socket =
            try {
              server.accept()
            } catch (_: Exception) {
              break
            }
          Thread { serveAdmin(socket, body, hits) }.start()
        }
      }
    thread.isDaemon = true
    thread.start()
    return LoopbackPage(server, server.localPort, hits)
  }

  private fun serveAdmin(socket: Socket, body: String, hits: AtomicInteger) {
    socket.use { client ->
      val reader = BufferedReader(InputStreamReader(client.getInputStream(), Charsets.US_ASCII))
      val request = reader.readLine().orEmpty()
      while (true) {
        val line = reader.readLine() ?: break
        if (line.isEmpty()) break
      }
      if (request.startsWith("GET /admin")) {
        hits.incrementAndGet()
      }
      val payload = body.toByteArray(Charsets.UTF_8)
      val headers =
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: ${payload.size}\r\nConnection: close\r\n\r\n"
      val output = client.getOutputStream()
      output.write(headers.toByteArray(Charsets.US_ASCII))
      output.write(payload)
      output.flush()
    }
  }

  private data class LoopbackPage(val server: ServerSocket, val port: Int, val hits: AtomicInteger) {
    fun close() {
      server.close()
    }
  }

  private data class Harness(
    val canvas: CanvasController,
    val web: FetchingWebView,
    val dispatcher: InvokeDispatcher,
  ) {
    fun attachAndExpectScaffold() {
      canvas.attach(web)
      assertTrue(
        "canvas did not call WebView.loadUrl; double is not on the load path (${web.loadedUrls})",
        web.loadedUrls.any { it == FetchingWebView.SCAFFOLD },
      )
      web.loadedUrls.clear()
      assertEquals(FetchingWebView.SCAFFOLD, web.committedUrl)
    }
  }

  /**
   * Stands in for android.webkit.WebView at the API the canvas controller calls.
   * loadUrl is the navigation WebViewChromium forwards to AwContents.loadUrl with the
   * same string. For the test server prefix, the double performs that URL's HTTP GET
   * and keeps the body text. evaluateJavascript returns that text as a JSON string
   * when the script reads the document, matching the result callback contract.
   */
  private class FetchingWebView(context: Context, private val fetchPrefix: String) : WebView(context) {
    val loadedUrls = mutableListOf<String>()
    var committedUrl: String? = null
      private set
    private var documentText: String = ""

    override fun loadUrl(url: String) {
      loadedUrls += url
      committedUrl = url
      if (fetchPrefix.isNotEmpty() && url == fetchPrefix) {
        documentText = fetchBodyText(url)
      } else {
        documentText = ""
      }
    }

    @Suppress("UNUSED_PARAMETER")
    override fun loadUrl(url: String, additionalHttpHeaders: Map<String, String>) {
      loadUrl(url)
    }

    override fun getUrl(): String? = committedUrl

    override fun evaluateJavascript(script: String, resultCallback: ValueCallback<String>?) {
      val value =
        if (script.contains("innerText") || script.contains("textContent")) {
          JSONObject.quote(documentText)
        } else {
          "null"
        }
      resultCallback?.onReceiveValue(value)
    }

    private fun fetchBodyText(url: String): String {
      val connection = (URL(url).openConnection() as HttpURLConnection)
      connection.instanceFollowRedirects = false
      connection.connectTimeout = 2_000
      connection.readTimeout = 2_000
      return try {
        val html = connection.inputStream.bufferedReader().use { it.readText() }
        val body = BODY.find(html)?.groupValues?.get(1) ?: html
        body.replace(Regex("<[^>]+>"), "").trim()
      } finally {
        connection.disconnect()
      }
    }

    companion object {
      const val SCAFFOLD = "file:///android_asset/CanvasScaffold/scaffold.html"
      private val BODY = Regex("(?is)<body[^>]*>(.*)</body>")
    }
  }

  private companion object {
    const val MARKER = "router-admin-marker-9f3c"
    const val PAGE_TEXT_JS = "document.body.innerText"
  }
}
