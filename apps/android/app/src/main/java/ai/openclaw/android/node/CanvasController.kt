package ai.openclaw.android.node

import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Looper
import android.util.Log
import android.webkit.WebView
import androidx.core.graphics.createBitmap
import androidx.core.graphics.scale
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import android.util.Base64
import org.json.JSONObject
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import ai.openclaw.android.BuildConfig
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.resume

class CanvasController {
  enum class SnapshotFormat(val rawValue: String) {
    Png("png"),
    Jpeg("jpeg"),
  }

  enum class ReadAction {
    Eval,
    Snapshot,
  }

  /** Asks the user on this device whether the agent may read a non-canvas page. */
  interface ReadConfirmer {
    suspend fun confirm(origin: String, action: ReadAction): Boolean
  }

  /** Identity of the page an agent read is authorized against. */
  data class CanvasDocument(
    val generation: Int,
    val committedUrl: String?,
    val visibleUrl: String?,
    val verdict: CanvasUrlPolicy.Verdict,
  )

  class CanvasReadException(val code: String, message: String) : Exception(message)

  @Volatile private var webView: WebView? = null
  @Volatile private var url: String? = null
  @Volatile private var debugStatusEnabled: Boolean = false
  @Volatile private var debugStatusTitle: String? = null
  @Volatile private var debugStatusSubtitle: String? = null
  @Volatile private var trustedCanvasHostUrl: String? = null
  @Volatile private var committedUrl: String? = null
  @Volatile private var readConfirmer: ReadConfirmer? = null
  @Volatile private var approvedReadDocument: CanvasDocument? = null
  private val documentGeneration = AtomicInteger(0)
  private val committedDocumentHasUntrustedFrames = AtomicBoolean(false)

  private val scaffoldAssetUrl = CanvasUrlPolicy.SCAFFOLD_URL

  private fun clampJpegQuality(quality: Double?): Int {
    val q = (quality ?: 0.82).coerceIn(0.1, 1.0)
    return (q * 100.0).toInt().coerceIn(1, 100)
  }

  fun attach(webView: WebView) {
    this.webView = webView
    reload()
    applyDebugStatus()
  }

  /**
   * Loads [url] if the canvas URL policy allows it. Refused targets leave the current page untouched
   * and return false.
   */
  fun navigate(url: String): Boolean {
    val trimmed = url.trim()
    if (trimmed.isBlank() || trimmed == "/") {
      this.url = null
      reload()
      return true
    }
    if (verdict(trimmed) is CanvasUrlPolicy.Verdict.Blocked) return false
    this.url = trimmed
    reload()
    return true
  }

  /** Trusts only the canvas host the connected gateway advertises. */
  fun setTrustedCanvasHost(url: String?) {
    trustedCanvasHostUrl = url?.trim()?.takeIf { it.isNotEmpty() }
  }

  fun attachReadConfirmer(confirmer: ReadConfirmer?) {
    readConfirmer = confirmer
  }

  fun verdict(url: String): CanvasUrlPolicy.Verdict = CanvasUrlPolicy.evaluate(url, trustedCanvasHostUrl)

  /** WebViewClient.shouldOverrideUrlLoading: page links, script navigations, and redirects. */
  fun shouldBlockNavigation(url: String): Boolean = verdict(url) is CanvasUrlPolicy.Verdict.Blocked

  /**
   * WebViewClient.shouldInterceptRequest (called off the main thread for every request): blocks
   * private-network requests and plain-http requests to other hosts, whose names may resolve to LAN
   * addresses.
   */
  fun shouldBlockRequest(url: String, isForMainFrame: Boolean, accept: String?): Boolean {
    val host = trustedCanvasHostUrl
    if (isForMainFrame) return verdict(url) is CanvasUrlPolicy.Verdict.Blocked
    if (CanvasUrlPolicy.isPrivateNetworkRequest(url, host)) return true
    val requestHost = CanvasUrlPolicy.hostOf(url)
    if (url.startsWith("http://", ignoreCase = true) && requestHost != null) {
      val documentHost = committedUrl?.let { CanvasUrlPolicy.hostOf(it) }
      val canvasHost = host?.let { CanvasUrlPolicy.hostOf(it) }
      if (requestHost != documentHost && requestHost != canvasHost) return true
    }
    if (accept?.trimStart()?.startsWith("text/html", ignoreCase = true) == true &&
      verdict(url) == CanvasUrlPolicy.Verdict.PublicWeb
    ) {
      // A frame from another origin is now part of what snapshots capture.
      if (committedDocumentHasUntrustedFrames.compareAndSet(false, true)) {
        documentGeneration.incrementAndGet()
      }
    }
    return false
  }

  /** WebViewClient.onPageStarted: Chromium reports this once the main-frame navigation commits. */
  fun onPageStarted(url: String?) {
    committedUrl = url
    committedDocumentHasUntrustedFrames.set(false)
    documentGeneration.incrementAndGet()
    if (url != null && verdict(url) is CanvasUrlPolicy.Verdict.Blocked) {
      this.url = null
      reload()
    }
  }

  fun currentUrl(): String? = url

  fun isDefaultCanvas(): Boolean = url == null

  fun setDebugStatusEnabled(enabled: Boolean) {
    debugStatusEnabled = enabled
    applyDebugStatus()
  }

  fun setDebugStatus(title: String?, subtitle: String?) {
    debugStatusTitle = title
    debugStatusSubtitle = subtitle
    applyDebugStatus()
  }

  fun onPageFinished() {
    applyDebugStatus()
  }

  private inline fun withWebViewOnMain(crossinline block: (WebView) -> Unit) {
    val wv = webView ?: return
    if (Looper.myLooper() == Looper.getMainLooper()) {
      block(wv)
    } else {
      wv.post { block(wv) }
    }
  }

  private fun reload() {
    val currentUrl = url?.takeIf { verdict(it) !is CanvasUrlPolicy.Verdict.Blocked }
    withWebViewOnMain { wv ->
      if (currentUrl == null) {
        if (BuildConfig.DEBUG) {
          Log.d("OpenClawCanvas", "load scaffold: $scaffoldAssetUrl")
        }
        wv.loadUrl(scaffoldAssetUrl)
      } else {
        if (BuildConfig.DEBUG) {
          Log.d("OpenClawCanvas", "load url: $currentUrl")
        }
        wv.loadUrl(currentUrl)
      }
    }
  }

  private fun applyDebugStatus() {
    val enabled = debugStatusEnabled
    val title = debugStatusTitle
    val subtitle = debugStatusSubtitle
    withWebViewOnMain { wv ->
      val titleJs = title?.let { JSONObject.quote(it) } ?: "null"
      val subtitleJs = subtitle?.let { JSONObject.quote(it) } ?: "null"
      val js = """
        (() => {
          try {
            const api = globalThis.__openclaw;
            if (!api) return;
            if (typeof api.setDebugStatusEnabled === 'function') {
              api.setDebugStatusEnabled(${if (enabled) "true" else "false"});
            }
            if (!${if (enabled) "true" else "false"}) return;
            if (typeof api.setStatus === 'function') {
              api.setStatus($titleJs, $subtitleJs);
            }
          } catch (_) {}
        })();
      """.trimIndent()
      wv.evaluateJavascript(js, null)
    }
  }

  suspend fun eval(javaScript: String): String =
    withContext(Dispatchers.Main) {
      val wv = webView ?: throw IllegalStateException("no webview")
      suspendCancellableCoroutine { cont ->
        wv.evaluateJavascript(javaScript) { result ->
          cont.resume(result ?: "")
        }
      }
    }

  suspend fun currentDocument(): CanvasDocument =
    withContext(Dispatchers.Main) {
      val visible = webView?.url
      val committed = committedUrl
      val committedVerdict = committed?.let { verdict(it) } ?: CanvasUrlPolicy.Verdict.Trusted
      val visibleVerdict = visible?.let { verdict(it) } ?: CanvasUrlPolicy.Verdict.Trusted
      val untrustedFrames = committedDocumentHasUntrustedFrames.get()
      val documentVerdict =
        when {
          committedVerdict is CanvasUrlPolicy.Verdict.Blocked -> committedVerdict
          visibleVerdict is CanvasUrlPolicy.Verdict.Blocked -> visibleVerdict
          committedVerdict == CanvasUrlPolicy.Verdict.Trusted &&
            visibleVerdict == CanvasUrlPolicy.Verdict.Trusted &&
            !untrustedFrames -> CanvasUrlPolicy.Verdict.Trusted
          else -> CanvasUrlPolicy.Verdict.PublicWeb
        }
      CanvasDocument(documentGeneration.get(), committed, visible, documentVerdict)
    }

  /**
   * Bundled canvas pages and the gateway canvas host are readable; any other page needs the user's
   * confirmation on this device, scoped to that exact document.
   */
  suspend fun authorizeAgentRead(action: ReadAction): CanvasDocument {
    val document = currentDocument()
    when (val verdict = document.verdict) {
      CanvasUrlPolicy.Verdict.Trusted -> return document
      is CanvasUrlPolicy.Verdict.Blocked ->
        throw CanvasReadException("CANVAS_READ_BLOCKED", "CANVAS_READ_BLOCKED: ${verdict.reason}")
      CanvasUrlPolicy.Verdict.PublicWeb -> Unit
    }
    if (approvedReadDocument == document) return document
    val origin = originLabel(document.committedUrl ?: document.visibleUrl)
    val allowed = readConfirmer?.confirm(origin, action) ?: false
    if (!allowed) {
      throw CanvasReadException("CANVAS_READ_DENIED", "CANVAS_READ_DENIED: the user did not allow reading $origin")
    }
    if (currentDocument() != document) {
      throw CanvasReadException(
        "CANVAS_PAGE_CHANGED",
        "CANVAS_PAGE_CHANGED: canvas page changed while waiting for approval",
      )
    }
    approvedReadDocument = document
    return document
  }

  /** Runs agent JavaScript and returns its result only if the page is still the authorized one. */
  suspend fun eval(javaScript: String, authorizedFor: CanvasDocument): String {
    requireCurrentDocument(authorizedFor)
    val result = eval(javaScript)
    requireCurrentDocument(authorizedFor)
    return result
  }

  suspend fun snapshotBase64(
    format: SnapshotFormat,
    quality: Double?,
    maxWidth: Int?,
    authorizedFor: CanvasDocument,
  ): String {
    requireCurrentDocument(authorizedFor)
    val result = snapshotBase64(format = format, quality = quality, maxWidth = maxWidth)
    requireCurrentDocument(authorizedFor)
    return result
  }

  private suspend fun requireCurrentDocument(document: CanvasDocument) {
    if (currentDocument() != document) {
      throw CanvasReadException("CANVAS_PAGE_CHANGED", "CANVAS_PAGE_CHANGED: canvas page changed during the request")
    }
  }

  private fun originLabel(url: String?): String {
    if (url.isNullOrBlank()) return "the current canvas page"
    val schemeEnd = url.indexOf("://")
    if (schemeEnd < 0) return url
    val authorityEnd = url.indexOfAny(charArrayOf('/', '?', '#'), startIndex = schemeEnd + 3)
    return if (authorityEnd < 0) url else url.substring(0, authorityEnd)
  }

  suspend fun snapshotPngBase64(maxWidth: Int?): String =
    withContext(Dispatchers.Main) {
      val wv = webView ?: throw IllegalStateException("no webview")
      val bmp = wv.captureBitmap()
      val scaled =
        if (maxWidth != null && maxWidth > 0 && bmp.width > maxWidth) {
          val h = (bmp.height.toDouble() * (maxWidth.toDouble() / bmp.width.toDouble())).toInt().coerceAtLeast(1)
          bmp.scale(maxWidth, h)
        } else {
          bmp
        }

      val out = ByteArrayOutputStream()
      scaled.compress(Bitmap.CompressFormat.PNG, 100, out)
      Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
    }

  suspend fun snapshotBase64(format: SnapshotFormat, quality: Double?, maxWidth: Int?): String =
    withContext(Dispatchers.Main) {
      val wv = webView ?: throw IllegalStateException("no webview")
      val bmp = wv.captureBitmap()
      val scaled =
        if (maxWidth != null && maxWidth > 0 && bmp.width > maxWidth) {
          val h = (bmp.height.toDouble() * (maxWidth.toDouble() / bmp.width.toDouble())).toInt().coerceAtLeast(1)
          bmp.scale(maxWidth, h)
        } else {
          bmp
        }

      val out = ByteArrayOutputStream()
      val (compressFormat, compressQuality) =
        when (format) {
          SnapshotFormat.Png -> Bitmap.CompressFormat.PNG to 100
          SnapshotFormat.Jpeg -> Bitmap.CompressFormat.JPEG to clampJpegQuality(quality)
        }
      scaled.compress(compressFormat, compressQuality, out)
      Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
    }

  private suspend fun WebView.captureBitmap(): Bitmap =
    suspendCancellableCoroutine { cont ->
      val width = width.coerceAtLeast(1)
      val height = height.coerceAtLeast(1)
      val bitmap = createBitmap(width, height, Bitmap.Config.ARGB_8888)

      // WebView isn't supported by PixelCopy.request(...) directly; draw() is the most reliable
      // cross-version snapshot for this lightweight "canvas" use-case.
      draw(Canvas(bitmap))
      cont.resume(bitmap)
    }

  companion object {
    data class SnapshotParams(val format: SnapshotFormat, val quality: Double?, val maxWidth: Int?)

    fun parseNavigateUrl(paramsJson: String?): String {
      val obj = parseParamsObject(paramsJson) ?: return ""
      return obj.string("url").trim()
    }

    fun parseEvalJs(paramsJson: String?): String? {
      val obj = parseParamsObject(paramsJson) ?: return null
      val js = obj.string("javaScript").trim()
      return js.takeIf { it.isNotBlank() }
    }

    fun parseSnapshotMaxWidth(paramsJson: String?): Int? {
      val obj = parseParamsObject(paramsJson) ?: return null
      if (!obj.containsKey("maxWidth")) return null
      val width = obj.int("maxWidth") ?: 0
      return width.takeIf { it > 0 }
    }

    fun parseSnapshotFormat(paramsJson: String?): SnapshotFormat {
      val obj = parseParamsObject(paramsJson) ?: return SnapshotFormat.Jpeg
      val raw = obj.string("format").trim().lowercase()
      return when (raw) {
        "png" -> SnapshotFormat.Png
        "jpeg", "jpg" -> SnapshotFormat.Jpeg
        "" -> SnapshotFormat.Jpeg
        else -> SnapshotFormat.Jpeg
      }
    }

    fun parseSnapshotQuality(paramsJson: String?): Double? {
      val obj = parseParamsObject(paramsJson) ?: return null
      if (!obj.containsKey("quality")) return null
      val q = obj.double("quality") ?: Double.NaN
      if (!q.isFinite()) return null
      return q.coerceIn(0.1, 1.0)
    }

    fun parseSnapshotParams(paramsJson: String?): SnapshotParams {
      return SnapshotParams(
        format = parseSnapshotFormat(paramsJson),
        quality = parseSnapshotQuality(paramsJson),
        maxWidth = parseSnapshotMaxWidth(paramsJson),
      )
    }

    private val json = Json { ignoreUnknownKeys = true }

    private fun parseParamsObject(paramsJson: String?): JsonObject? {
      val raw = paramsJson?.trim().orEmpty()
      if (raw.isEmpty()) return null
      return try {
        json.parseToJsonElement(raw).asObjectOrNull()
      } catch (_: Throwable) {
        null
      }
    }

    private fun JsonElement?.asObjectOrNull(): JsonObject? = this as? JsonObject

    private fun JsonObject.string(key: String): String {
      val prim = this[key] as? JsonPrimitive ?: return ""
      val raw = prim.content
      return raw.takeIf { it != "null" }.orEmpty()
    }

    private fun JsonObject.int(key: String): Int? {
      val prim = this[key] as? JsonPrimitive ?: return null
      return prim.content.toIntOrNull()
    }

    private fun JsonObject.double(key: String): Double? {
      val prim = this[key] as? JsonPrimitive ?: return null
      return prim.content.toDoubleOrNull()
    }
  }
}
