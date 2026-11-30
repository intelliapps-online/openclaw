package ai.openclaw.android.node;

import android.webkit.ValueCallback;
import android.webkit.WebView;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicInteger;
import org.robolectric.annotation.Implementation;
import org.robolectric.annotation.Implements;
import org.robolectric.shadows.ShadowWebView;

/**
 * Records navigations and lets a test choose what {@link WebView#getUrl()} returns.
 *
 * <p>The first read is the document that invoked the bridge. Later reads are a fresh lookup. A fix
 * that authorizes one and uses the other fails the origin-gate tests.
 */
@Implements(WebView.class)
public class OriginGateShadowWebView extends ShadowWebView {
  public static volatile String lastLoadedUrl;
  public static volatile Script script;

  public static final class Script {
    public volatile String firstUrl;
    public volatile String laterUrl;
    public final CountDownLatch firstRead = new CountDownLatch(1);
    public final CountDownLatch releaseLater = new CountDownLatch(1);
    public final AtomicInteger reads = new AtomicInteger();
  }

  @Implementation
  protected void loadUrl(String url) {
    lastLoadedUrl = url;
    super.loadUrl(url);
  }

  @Implementation
  protected void loadUrl(String url, java.util.Map<String, String> additionalHttpHeaders) {
    lastLoadedUrl = url;
    super.loadUrl(url, additionalHttpHeaders);
  }

  @Implementation
  protected String getUrl() {
    Script current = script;
    if (current == null) {
      return super.getUrl();
    }
    int n = current.reads.incrementAndGet();
    if (n == 1) {
      current.firstRead.countDown();
      return current.firstUrl;
    }
    try {
      if (!current.releaseLater.await(5, java.util.concurrent.TimeUnit.SECONDS)) {
        return current.laterUrl;
      }
    } catch (InterruptedException interrupted) {
      Thread.currentThread().interrupt();
    }
    return current.laterUrl;
  }

  @Implementation
  public void evaluateJavascript(String scriptText, ValueCallback<String> callback) {
    if (callback != null) {
      callback.onReceiveValue("null");
    }
  }
}
