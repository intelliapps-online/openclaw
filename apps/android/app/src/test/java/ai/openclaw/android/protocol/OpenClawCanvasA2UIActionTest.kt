package ai.openclaw.android.protocol

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class OpenClawCanvasA2UIActionTest {
  @Test
  fun extractActionNameAcceptsNameOrAction() {
    val nameObj = Json.parseToJsonElement("{\"name\":\"Hello\"}").jsonObject
    assertEquals("Hello", OpenClawCanvasA2UIAction.extractActionName(nameObj))

    val actionObj = Json.parseToJsonElement("{\"action\":\"Wave\"}").jsonObject
    assertEquals("Wave", OpenClawCanvasA2UIAction.extractActionName(actionObj))

    val fallbackObj =
      Json.parseToJsonElement("{\"name\":\"  \",\"action\":\"Fallback\"}").jsonObject
    assertEquals("Fallback", OpenClawCanvasA2UIAction.extractActionName(fallbackObj))
  }

  @Test
  fun formatAgentMessageMatchesSharedSpec() {
    val msg =
      OpenClawCanvasA2UIAction.formatAgentMessage(
        actionName = "Get Weather",
        sessionKey = "main",
        surfaceId = "main",
        sourceComponentId = "btnWeather",
        host = "Peter’s iPad",
        instanceId = "ipad16,6",
        contextJson = "{\"city\":\"Vienna\"}",
      )

    assertEquals(
      "CANVAS_A2UI action=Get_Weather session=main surface=main component=btnWeather host=Peter_s_iPad instance=ipad16_6 ctx={\"city\":\"Vienna\"} default=update_canvas",
      msg,
    )
  }

  @Test
  fun canvasHostOriginRequiresAdvertisedSchemeHostAndPort() {
    val advertised = "http://gateway-host.example:18789"
    assertTrue(OpenClawCanvasA2UIAction.isCanvasHostOrigin("http://gateway-host.example:18789", advertised))
    assertTrue(OpenClawCanvasA2UIAction.isCanvasHostOrigin("http://GATEWAY-HOST.example:18789", advertised))
    assertFalse(OpenClawCanvasA2UIAction.isCanvasHostOrigin("https://gateway-host.example:18789", advertised))
    assertFalse(OpenClawCanvasA2UIAction.isCanvasHostOrigin("http://gateway-host.example:18790", advertised))
    assertFalse(OpenClawCanvasA2UIAction.isCanvasHostOrigin("http://gateway-host.example", advertised))
    assertFalse(OpenClawCanvasA2UIAction.isCanvasHostOrigin("http://192.168.1.50:18789", advertised))
    assertFalse(OpenClawCanvasA2UIAction.isCanvasHostOrigin("http://printer:18789", advertised))
    assertFalse(OpenClawCanvasA2UIAction.isCanvasHostOrigin("file://", advertised))
    assertFalse(OpenClawCanvasA2UIAction.isCanvasHostOrigin("null", advertised))
    assertFalse(OpenClawCanvasA2UIAction.isCanvasHostOrigin("http://gateway-host.example:18789", null))
    assertFalse(OpenClawCanvasA2UIAction.isCanvasHostOrigin("http://gateway-host.example:18789", " "))

    val tailnet = "https://node.tailnet.ts.net"
    assertTrue(OpenClawCanvasA2UIAction.isCanvasHostOrigin("https://node.tailnet.ts.net", tailnet))
    assertTrue(OpenClawCanvasA2UIAction.isCanvasHostOrigin("https://node.tailnet.ts.net:443", tailnet))
    assertFalse(OpenClawCanvasA2UIAction.isCanvasHostOrigin("https://other-device.tailnet.ts.net", tailnet))
    assertTrue(OpenClawCanvasA2UIAction.isCanvasHostOrigin("http://[fd00::1]:18789", "http://[fd00::1]:18789"))
  }

  @Test
  fun jsDispatchA2uiStatusIsStable() {
    val js = OpenClawCanvasA2UIAction.jsDispatchA2UIActionStatus(actionId = "a1", ok = true, error = null)
    assertEquals(
      "window.dispatchEvent(new CustomEvent('openclaw:a2ui-action-status', { detail: { id: \"a1\", ok: true, error: \"\" } }));",
      js,
    )
  }
}
