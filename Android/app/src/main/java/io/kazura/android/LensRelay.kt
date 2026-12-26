package io.kazura.android

import android.util.Base64
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/**
 * The Comics page's way to Google Lens: post the page's bytes, hand back
 * Lens's bytes, understand neither.
 *
 * The twin of `desktop/src/main/ocr/lens-relay.js`, and it keeps that file's
 * rules exactly — one fixed endpoint, Chromium's key, the same size caps, at
 * most three in flight, and the same error codes, which the page shows as-is.
 * The request is built and the response parsed on kazura.io
 * (`client/src/lib/comic-lens.ts`, a port of Fushi's manga OCR); this side is
 * transport only, so the two hosts cannot disagree about what a comic page
 * says. The image goes from the phone to Google and never through
 * kazura.io.
 */
object LensRelay {
    private const val ENDPOINT = "https://lensfrontend-pa.googleapis.com/v1/crupload"

    /* The key Chromium ships for its Lens overlay — a public client identifier
       compiled into the browser, the same one desktop/src/main/ocr/lens.js
       sends. */
    private const val API_KEY = "AIzaSyDr2UxVnv_U85AbhhY8XSHSIavUW0DC-sY"

    private const val MAX_REQUEST_BYTES = 10 * 1024 * 1024
    private const val MAX_RESPONSE_BYTES = 12 * 1024 * 1024
    private const val MAX_IN_FLIGHT = 3
    private const val TIMEOUT_MS = 60_000

    class RelayError(val code: String) : Exception(code)

    private val inFlight = AtomicInteger(0)
    private val pool = Executors.newFixedThreadPool(MAX_IN_FLIGHT)

    /** Posts on a worker thread; [done] is called there with base64 or an error code. */
    fun relay(base64Body: String, done: (Result<String>) -> Unit) {
        val body = try {
            Base64.decode(base64Body, Base64.DEFAULT)
        } catch (_: IllegalArgumentException) {
            null
        }
        /* A LensOverlayServerRequest opens with field 1, length-delimited:
           0x0a. Not a validation of the image, a refusal to post something
           that is plainly not a Lens request. */
        if (body == null || body.isEmpty() || body.size > MAX_REQUEST_BYTES || body[0] != 0x0a.toByte()) {
            done(Result.failure(RelayError("bad-request")))
            return
        }
        if (inFlight.incrementAndGet() > MAX_IN_FLIGHT) {
            inFlight.decrementAndGet()
            done(Result.failure(RelayError("busy")))
            return
        }
        pool.execute {
            try {
                done(Result.success(post(body)))
            } catch (error: RelayError) {
                done(Result.failure(error))
            } catch (_: SocketTimeoutException) {
                done(Result.failure(RelayError("timeout")))
            } catch (_: IOException) {
                done(Result.failure(RelayError("network")))
            } finally {
                inFlight.decrementAndGet()
            }
        }
    }

    private fun post(body: ByteArray): String {
        val connection = URL(ENDPOINT).openConnection() as HttpURLConnection
        try {
            connection.requestMethod = "POST"
            connection.connectTimeout = TIMEOUT_MS
            connection.readTimeout = TIMEOUT_MS
            connection.doOutput = true
            connection.setFixedLengthStreamingMode(body.size)
            connection.setRequestProperty("Content-Type", "application/x-protobuf")
            connection.setRequestProperty("X-Goog-Api-Key", API_KEY)
            connection.outputStream.use { it.write(body) }
            val status = connection.responseCode
            if (status !in 200..299) throw RelayError("http-$status")
            if (connection.contentLengthLong > MAX_RESPONSE_BYTES) throw RelayError("too-large")
            val out = ByteArrayOutputStream()
            connection.inputStream.use { input ->
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    val read = input.read(buffer)
                    if (read < 0) break
                    out.write(buffer, 0, read)
                    if (out.size() > MAX_RESPONSE_BYTES) throw RelayError("too-large")
                }
            }
            return Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
        } finally {
            connection.disconnect()
        }
    }
}
