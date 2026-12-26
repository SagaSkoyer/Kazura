package io.kazura.android

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.util.Base64
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import org.json.JSONArray
import org.json.JSONObject
import java.io.FileInputStream
import java.nio.ByteBuffer
import java.security.SecureRandom
import java.util.concurrent.Executors

/**
 * The Comics library's files: picked in the system document picker, remembered
 * under an opaque token, read where they lie.
 *
 * The twin of `desktop/src/main/comic-files.js`, with the same four requests
 * (pick, read, stat, forget), the same caps and the same error codes; the
 * page's half is `client/src/lib/comic-files.ts`. Nothing is copied: the
 * library on kazura.io stores tokens, and every page is read from the
 * user's own file when it is shown.
 *
 * What makes a token outlive the app is a **persisted read grant**
 * (`takePersistableUriPermission`) on the picked document — or, for a folder,
 * on the tree, which covers every page in it. The page never sees a URI, and
 * can only read what the user picked in the system's own picker.
 */
class ComicFiles(private val activity: ComponentActivity) {

    private val prefs by lazy { activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE) }
    private val io = Executors.newFixedThreadPool(2)
    private val main = Handler(Looper.getMainLooper())
    private val random = SecureRandom()

    /* One picker at a time; its answer goes to whoever asked. */
    private var pendingPick: ((JSONObject) -> Unit)? = null

    private val openDocuments = activity.registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        val reply = pendingPick ?: return@registerForActivityResult
        pendingPick = null
        io.execute { answer(reply) { JSONObject().put("files", describeDocuments(uris)) } }
    }

    private val openTree = activity.registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { tree ->
        val reply = pendingPick ?: return@registerForActivityResult
        pendingPick = null
        io.execute { answer(reply) { JSONObject().put("files", if (tree == null) JSONArray() else describeTree(tree)) } }
    }

    class ComicFileError(val code: String) : Exception(code)

    /** `reply` is called on the main thread with `ok` and the answer, or `error`. */
    fun pick(mode: String, reply: (JSONObject) -> Unit) {
        if (pendingPick != null) {
            reply(JSONObject().put("ok", false).put("error", "busy"))
            return
        }
        pendingPick = reply
        // Any type: providers label a .cbz anything from application/zip to
        // application/octet-stream, so the page filters by name instead.
        if (mode == "folder") openTree.launch(null) else openDocuments.launch(arrayOf("*/*"))
    }

    fun read(token: String, start: Long, end: Long, reply: (JSONObject) -> Unit) {
        io.execute {
            answer(reply) {
                if (start < 0 || end < start) throw ComicFileError("bad-request")
                if (end - start > MAX_READ) throw ComicFileError("too-large")
                JSONObject().put("body", Base64.encodeToString(readRange(uriOf(token), start, (end - start).toInt()), Base64.NO_WRAP))
            }
        }
    }

    fun stat(token: String, reply: (JSONObject) -> Unit) {
        io.execute {
            answer(reply) {
                val size = sizeOf(uriOf(token))
                JSONObject().put("exists", size != null).put("size", size ?: 0L)
            }
        }
    }

    fun forget(token: String) {
        val entry = entryOf(token) ?: return
        prefs.edit().remove(token).apply()
        /* Release the grant once no other token still relies on it. */
        val grant = entry.optString("grant")
        val stillUsed = prefs.all.values.any { (it as? String)?.let { raw -> JSONObject(raw).optString("grant") } == grant }
        if (grant.isNotEmpty() && !stillUsed) {
            try {
                activity.contentResolver.releasePersistableUriPermission(Uri.parse(grant), Intent.FLAG_GRANT_READ_URI_PERMISSION)
            } catch (_: Exception) {
            }
        }
    }

    /* ---------------------------------------------------------------- */

    private fun answer(reply: (JSONObject) -> Unit, work: () -> JSONObject) {
        val result = try {
            work().put("ok", true)
        } catch (error: ComicFileError) {
            JSONObject().put("ok", false).put("error", error.code)
        } catch (_: SecurityException) {
            JSONObject().put("ok", false).put("error", "missing")
        } catch (_: Exception) {
            JSONObject().put("ok", false).put("error", "failed")
        }
        main.post { reply(result) }
    }

    private fun entryOf(token: String): JSONObject? {
        if (!TOKEN.matches(token)) throw ComicFileError("bad-request")
        return prefs.getString(token, null)?.let { JSONObject(it) }
    }

    private fun uriOf(token: String): Uri =
        Uri.parse((entryOf(token) ?: throw ComicFileError("unknown-file")).getString("uri"))

    /* One token per document: picking the same file twice reuses it. */
    private fun mint(uri: Uri, grant: Uri): String {
        for ((token, raw) in prefs.all) {
            if ((raw as? String)?.let { JSONObject(it).optString("uri") } == uri.toString()) return token
        }
        val bytes = ByteArray(16).also { random.nextBytes(it) }
        val token = bytes.joinToString("") { "%02x".format(it) }
        prefs.edit().putString(token, JSONObject().put("uri", uri.toString()).put("grant", grant.toString()).toString()).apply()
        return token
    }

    private fun persist(uri: Uri) {
        try {
            activity.contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        } catch (_: SecurityException) {
            /* A provider that offers no persistable grant still reads for now. */
        }
    }

    private fun describeDocuments(uris: List<Uri>): JSONArray {
        val files = JSONArray()
        for (uri in uris) {
            persist(uri)
            val (name, size) = nameAndSize(uri) ?: continue
            files.put(JSONObject().put("token", mint(uri, uri)).put("name", name).put("size", size))
        }
        return files
    }

    /* Page images and archives under the picked folder, a few levels down,
       named "Folder/sub/page.png" — the same shape the desktop answers with. */
    private fun describeTree(tree: Uri): JSONArray {
        persist(tree)
        val files = JSONArray()
        val rootId = DocumentsContract.getTreeDocumentId(tree)
        val rootName = nameAndSize(DocumentsContract.buildDocumentUriUsingTree(tree, rootId))?.first ?: "Comic"
        fun walk(documentId: String, prefix: String, depth: Int) {
            if (depth > MAX_DEPTH || files.length() >= MAX_FOLDER_ENTRIES) return
            val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, documentId)
            activity.contentResolver.query(
                children,
                arrayOf(
                    DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                    DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                    DocumentsContract.Document.COLUMN_MIME_TYPE,
                    DocumentsContract.Document.COLUMN_SIZE,
                ),
                null, null, null,
            )?.use { cursor ->
                while (cursor.moveToNext() && files.length() < MAX_FOLDER_ENTRIES) {
                    val id = cursor.getString(0) ?: continue
                    val name = cursor.getString(1) ?: continue
                    if (name.startsWith(".") || name == "__MACOSX") continue
                    if (cursor.getString(2) == DocumentsContract.Document.MIME_TYPE_DIR) {
                        walk(id, "$prefix/$name", depth + 1)
                    } else if (IMAGE.containsMatchIn(name) || ARCHIVE.containsMatchIn(name)) {
                        val uri = DocumentsContract.buildDocumentUriUsingTree(tree, id)
                        files.put(
                            JSONObject().put("token", mint(uri, tree)).put("name", "$prefix/$name").put("size", cursor.getLong(3)),
                        )
                    }
                }
            }
        }
        walk(rootId, rootName, 1)
        return files
    }

    private fun nameAndSize(uri: Uri): Pair<String, Long>? =
        activity.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)
            ?.use { cursor -> if (cursor.moveToFirst()) Pair(cursor.getString(0) ?: "comic", cursor.getLong(1)) else null }

    private fun sizeOf(uri: Uri): Long? = try {
        nameAndSize(uri)?.second
    } catch (_: Exception) {
        null
    }

    private fun readRange(uri: Uri, start: Long, length: Int): ByteArray {
        val resolver = activity.contentResolver
        /* A seekable descriptor reads the range directly; a provider that
           only streams (a cloud document) is skipped forward instead. */
        try {
            resolver.openFileDescriptor(uri, "r")?.use { descriptor ->
                FileInputStream(descriptor.fileDescriptor).channel.use { channel ->
                    channel.position(start)
                    val buffer = ByteBuffer.allocate(length)
                    while (buffer.hasRemaining() && channel.read(buffer) > 0) Unit
                    return buffer.array().copyOf(buffer.position())
                }
            }
        } catch (error: java.io.FileNotFoundException) {
            throw ComicFileError("missing")
        } catch (_: Exception) {
            /* fall through to the stream */
        }
        val stream = try {
            resolver.openInputStream(uri)
        } catch (_: java.io.FileNotFoundException) {
            null
        } ?: throw ComicFileError("missing")
        stream.use { input ->
            var skipped = 0L
            while (skipped < start) {
                val step = input.skip(start - skipped)
                if (step <= 0) break
                skipped += step
            }
            val out = ByteArray(length)
            var filled = 0
            while (filled < length) {
                val n = input.read(out, filled, length - filled)
                if (n < 0) break
                filled += n
            }
            return out.copyOf(filled)
        }
    }

    companion object {
        private const val PREFS = "comic_files"
        private const val MAX_READ = 8L * 1024 * 1024
        private const val MAX_DEPTH = 3
        private const val MAX_FOLDER_ENTRIES = 5000
        private val TOKEN = Regex("^[0-9a-f]{32}$")
        private val IMAGE = Regex("\\.(jpe?g|png|webp|gif|bmp|avif)$", RegexOption.IGNORE_CASE)
        private val ARCHIVE = Regex("\\.(cbz|zip)$", RegexOption.IGNORE_CASE)
    }
}
