package io.kazura.android

import android.graphics.BitmapFactory
import android.util.Base64
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.Text
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.TextRecognizer
import com.google.mlkit.vision.text.TextRecognizerOptionsInterface
import com.google.mlkit.vision.text.chinese.ChineseTextRecognizerOptions
import com.google.mlkit.vision.text.devanagari.DevanagariTextRecognizerOptions
import com.google.mlkit.vision.text.japanese.JapaneseTextRecognizerOptions
import com.google.mlkit.vision.text.korean.KoreanTextRecognizerOptions
import com.google.mlkit.vision.text.latin.TextRecognizerOptions
import org.json.JSONArray
import org.json.JSONObject

/**
 * On-device OCR — the "Local" half of the OCR Option in Settings.
 *
 * The alternative is Google Lens, relayed by [LensRelay]. Lens reads vertical
 * Japanese and text over art markedly better; this answers in tens of
 * milliseconds instead of a network round trip, which on the OCR Reader surface is
 * the difference between a pop-up that appears as the finger lifts and one that
 * arrives a second later. Neither is the right default for everyone, so the
 * reader picks (`client/src/components/comic-settings.tsx`).
 *
 * **This is the one place the app answers with text rather than relaying
 * bytes**, and it has to be: the engine is native, so there is nothing for the
 * site to parse. It hands back a NEUTRAL SHAPE — lines of cells, each cell a
 * recognized string and its box, normalized to the image it was given exactly
 * as Lens's coordinates are — and `blocksFromCells` in
 * `client/src/lib/comic-ocr.ts` assembles the text and the UTF-16 offsets from
 * it. That keeps the Lens protobuf parse in the site alone, and keeps every
 * offset in the one place that knows the text is NFKC. Do not grow a parse, a
 * normalization or a reading-order rule here; the twin on the desktop side
 * (`desktop/src/main/ocr/windows-ocr.js`) answers the same shape.
 *
 * ML Kit's models are per SCRIPT, not per language, and they are unbundled —
 * the artifacts are the `play-services-mlkit-*` ones, so nothing ships in the
 * APK and the model for a script is downloaded by Play services the first time
 * it is used. A language with no model says so (`no-language`) rather than
 * guessing with the wrong script: Russian is Cyrillic, which ML Kit has no
 * model for at all, and reading it with the Latin model would return plausible
 * nonsense.
 */
object OcrEngine {

    class OcrError(val code: String) : Exception(code)

    private val recognizers = HashMap<String, TextRecognizer>()

    /* Kazura's language names (LENS_LANGUAGE in comic-lens.ts) to the script
       model that reads them. Russian is absent on purpose — see the note above. */
    private fun optionsFor(language: String): TextRecognizerOptionsInterface? = when (language) {
        "Japanese" -> JapaneseTextRecognizerOptions.Builder().build()
        "Mandarin" -> ChineseTextRecognizerOptions.Builder().build()
        "Korean" -> KoreanTextRecognizerOptions.Builder().build()
        "Hindi" -> DevanagariTextRecognizerOptions.Builder().build()
        "English", "Spanish", "French", "German", "Italian", "Portuguese" ->
            TextRecognizerOptions.Builder().build()
        else -> null
    }

    private fun recognizerFor(language: String): TextRecognizer {
        /* One client per script, kept for the life of the process: building one
           per request would re-open the model on every tap. */
        return recognizers.getOrPut(language) {
            val options = optionsFor(language) ?: throw OcrError("no-language")
            TextRecognition.getClient(options)
        }
    }

    /**
     * Recognise one base64 JPEG and answer with the neutral shape.
     *
     * `done` is called on the main thread (ML Kit's listeners are), exactly
     * once, with the blocks or with an [OcrError] whose `code` the site turns
     * into a sentence (`describeComicOcrError`).
     */
    fun recognize(base64: String, language: String, done: (Result<JSONObject>) -> Unit) {
        val recognizer = try {
            recognizerFor(language)
        } catch (error: OcrError) {
            done(Result.failure(error))
            return
        }

        val bitmap = try {
            val bytes = Base64.decode(base64, Base64.DEFAULT)
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
        } catch (_: Exception) {
            null
        }
        if (bitmap == null || bitmap.width <= 0 || bitmap.height <= 0) {
            done(Result.failure(OcrError("bad-image")))
            return
        }

        try {
            recognizer.process(InputImage.fromBitmap(bitmap, 0))
                .addOnSuccessListener { text ->
                    done(Result.success(encode(text, bitmap.width.toDouble(), bitmap.height.toDouble())))
                }
                .addOnFailureListener { done(Result.failure(OcrError("ocr-failed"))) }
        } catch (_: Exception) {
            done(Result.failure(OcrError("ocr-failed")))
        }
    }

    private fun encode(text: Text, width: Double, height: Double): JSONObject {
        val blocks = JSONArray()
        for (block in text.textBlocks) {
            val lines = JSONArray()
            for (line in block.lines) {
                val cells = JSONArray()
                for (element in line.elements) {
                    /* A symbol is one character for the CJK models, which is
                       what makes a tap land on a character rather than on a
                       whole word. A model that reports none — or a symbol with
                       no box — falls back to the element as a single cell: its
                       box then covers several characters, which is true, rather
                       than putting the line's offsets out. */
                    val symbols = element.symbols
                    if (symbols.isNullOrEmpty()) {
                        cell(element.text, element.boundingBox, width, height)?.let(cells::put)
                        continue
                    }
                    var placed = 0
                    for (symbol in symbols) {
                        cell(symbol.text, symbol.boundingBox, width, height)?.let {
                            cells.put(it)
                            placed++
                        }
                    }
                    if (placed == 0) cell(element.text, element.boundingBox, width, height)?.let(cells::put)
                }
                if (cells.length() > 0) lines.put(JSONObject().put("cells", cells))
            }
            if (lines.length() > 0) blocks.put(JSONObject().put("lines", lines))
        }
        return JSONObject().put("blocks", blocks)
    }

    private fun cell(
        text: String?,
        box: android.graphics.Rect?,
        width: Double,
        height: Double,
    ): JSONObject? {
        if (text.isNullOrEmpty() || box == null) return null
        if (box.width() <= 0 || box.height() <= 0) return null
        return JSONObject()
            .put("t", text)
            .put("x", box.left / width)
            .put("y", box.top / height)
            .put("w", box.width() / width)
            .put("h", box.height() / height)
    }
}
