package ai.openclaw.android.node

import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Loopback gateway that completes the Android node handshake and records `node.event` frames.
 * It speaks only the frames [ai.openclaw.android.gateway.GatewaySession] sends.
 */
class FakeNodeGateway(
  private val canvasHostUrl: String?,
  private val mainSessionKey: String,
) {
  val port: Int
  private val server: ServerSocket = ServerSocket(0)
  private val running = AtomicBoolean(true)
  private val events = CopyOnWriteArrayList<JSONObject>()
  private val acceptThread: Thread

  init {
    server.reuseAddress = true
    port = server.localPort
    acceptThread =
      Thread {
        while (running.get()) {
          val socket =
            try {
              server.accept()
            } catch (_: Throwable) {
              break
            }
          Thread { serve(socket) }.start()
        }
      }
    acceptThread.isDaemon = true
    acceptThread.start()
  }

  fun agentRequests(): List<JSONObject> {
    return events.filter { event ->
      event.optString("event") == "agent.request"
    }
  }

  fun clearEvents() {
    events.clear()
  }

  fun close() {
    running.set(false)
    try {
      server.close()
    } catch (_: Throwable) {
      // already closed
    }
  }

  private fun serve(socket: Socket) {
    socket.tcpNoDelay = true
    val input = BufferedInputStream(socket.getInputStream())
    val output = BufferedOutputStream(socket.getOutputStream())
    try {
      val request = readHttpHeaders(input)
      val key = header(request, "Sec-WebSocket-Key") ?: return
      val accept =
        Base64.getEncoder().encodeToString(
          MessageDigest.getInstance("SHA-1").digest(
            (key + WEBSOCKET_GUID).toByteArray(Charsets.US_ASCII),
          ),
        )
      val response =
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          "Sec-WebSocket-Accept: $accept\r\n\r\n"
      output.write(response.toByteArray(Charsets.US_ASCII))
      output.flush()
      val partial = StringBuilder()
      while (running.get() && !socket.isClosed) {
        val frame = readFrame(input) ?: break
        when (frame.opcode) {
          OPCODE_TEXT -> {
            partial.append(frame.text)
            if (frame.fin) {
              handleText(partial.toString(), output)
              partial.setLength(0)
            }
          }
          OPCODE_PING -> writeFrame(output, OPCODE_PONG, frame.payload)
          OPCODE_CLOSE -> break
          else -> Unit
        }
      }
    } catch (_: Throwable) {
      // The node reconnect loop treats a dropped socket as offline.
    } finally {
      try {
        socket.close()
      } catch (_: Throwable) {
        // ignore
      }
    }
  }

  private fun handleText(text: String, output: BufferedOutputStream) {
    val frame =
      try {
        JSONObject(text)
      } catch (_: Throwable) {
        return
      }
    if (frame.optString("type") != "req") return
    val id = frame.optString("id")
    val method = frame.optString("method")
    val params = frame.optJSONObject("params")
    if (method == "node.event" && params != null) {
      events.add(params)
    }
    val payload =
      when (method) {
        "connect" -> connectPayload()
        "config.get" -> JSONObject().put("config", JSONObject())
        else -> JSONObject()
      }
    val response =
      JSONObject()
        .put("type", "res")
        .put("id", id)
        .put("ok", true)
        .put("payload", payload)
    writeFrame(output, OPCODE_TEXT, response.toString().toByteArray(Charsets.UTF_8))
  }

  private fun connectPayload(): JSONObject {
    val payload =
      JSONObject()
        .put("server", JSONObject().put("host", "gateway.test"))
        .put(
          "snapshot",
          JSONObject().put(
            "sessionDefaults",
            JSONObject().put("mainSessionKey", mainSessionKey),
          ),
        )
    if (canvasHostUrl != null) {
      payload.put("canvasHostUrl", canvasHostUrl)
    }
    return payload
  }

  private fun writeFrame(output: BufferedOutputStream, opcode: Int, payload: ByteArray) {
    val header =
      if (payload.size < 126) {
        byteArrayOf((0x80 or opcode).toByte(), payload.size.toByte())
      } else {
        byteArrayOf(
          (0x80 or opcode).toByte(),
          126.toByte(),
          (payload.size shr 8).toByte(),
          (payload.size and 0xff).toByte(),
        )
      }
    synchronized(output) {
      output.write(header)
      output.write(payload)
      output.flush()
    }
  }

  private data class Frame(val fin: Boolean, val opcode: Int, val payload: ByteArray) {
    val text: String get() = payload.toString(Charsets.UTF_8)
  }

  private fun readFrame(input: BufferedInputStream): Frame? {
    val first = input.read()
    if (first < 0) return null
    val second = input.read()
    if (second < 0) return null
    val fin = first and 0x80 != 0
    val opcode = first and 0x0f
    var length = (second and 0x7f).toLong()
    if (length == 126L) {
      val hi = input.read()
      val lo = input.read()
      if (hi < 0 || lo < 0) return null
      length = ((hi shl 8) or lo).toLong()
    } else if (length == 127L) {
      length = 0
      repeat(8) {
        val byte = input.read()
        if (byte < 0) return null
        length = (length shl 8) or byte.toLong()
      }
    }
    val masked = second and 0x80 != 0
    val mask = ByteArray(4)
    if (masked) {
      if (readFully(input, mask) != mask.size) return null
    }
    if (length < 0 || length > MAX_FRAME) return null
    val payload = ByteArray(length.toInt())
    if (payload.isNotEmpty() && readFully(input, payload) != payload.size) return null
    if (masked) {
      for (i in payload.indices) {
        payload[i] = (payload[i].toInt() xor mask[i % 4].toInt()).toByte()
      }
    }
    return Frame(fin, opcode, payload)
  }

  private fun readFully(input: BufferedInputStream, buffer: ByteArray): Int {
    var offset = 0
    while (offset < buffer.size) {
      val n = input.read(buffer, offset, buffer.size - offset)
      if (n < 0) return offset
      offset += n
    }
    return offset
  }

  private fun readHttpHeaders(input: BufferedInputStream): String {
    val data = StringBuilder()
    while (!data.endsWith("\r\n\r\n")) {
      val byte = input.read()
      if (byte < 0) break
      data.append(byte.toChar())
      if (data.length > MAX_HEADERS) break
    }
    return data.toString()
  }

  private fun header(request: String, name: String): String? {
    val prefix = name.lowercase()
    for (line in request.split("\r\n")) {
      val separator = line.indexOf(':')
      if (separator <= 0) continue
      if (line.substring(0, separator).trim().lowercase() == prefix) {
        return line.substring(separator + 1).trim()
      }
    }
    return null
  }

  companion object {
    private const val WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
    private const val OPCODE_TEXT = 1
    private const val OPCODE_CLOSE = 8
    private const val OPCODE_PING = 9
    private const val OPCODE_PONG = 10
    private const val MAX_FRAME = 1_000_000
    private const val MAX_HEADERS = 64_000
  }
}
