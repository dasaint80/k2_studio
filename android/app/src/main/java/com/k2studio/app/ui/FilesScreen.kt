package com.k2studio.app.ui

import android.widget.Toast
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.k2studio.app.FileMeta
import com.k2studio.app.Fmt
import com.k2studio.app.K2Client
import com.k2studio.app.PrinterFile
import kotlinx.coroutines.launch
import org.json.JSONObject

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun FilesScreen() {
    var files by remember { mutableStateOf<List<PrinterFile>>(emptyList()) }
    var error by remember { mutableStateOf<String?>(null) }
    var refreshing by remember { mutableStateOf(false) }
    var reload by remember { mutableIntStateOf(0) }
    var filter by remember { mutableStateOf("") }
    var open by remember { mutableStateOf<PrinterFile?>(null) }

    val current by K2Client.current.collectAsState()
    LaunchedEffect(reload, current) {
        refreshing = true
        try { files = K2Client.files(); error = null } catch (e: Exception) { error = e.message }
        refreshing = false
    }

    Column(Modifier.fillMaxSize().padding(horizontal = 14.dp)) {
        Text("Files on the printer", style = MaterialTheme.typography.titleLarge, modifier = Modifier.padding(top = 14.dp, bottom = 8.dp))
        OutlinedTextField(filter, { filter = it }, Modifier.fillMaxWidth(), placeholder = { Text("Filter…") }, singleLine = true)
        error?.let { Text(it, color = Bad, modifier = Modifier.padding(vertical = 8.dp)) }
        PullToRefreshBox(isRefreshing = refreshing, onRefresh = { reload++ }, modifier = Modifier.fillMaxSize()) {
            LazyColumn(Modifier.fillMaxSize()) {
                items(files.filter { it.path.contains(filter, ignoreCase = true) }, key = { it.path }) { f ->
                    Column(Modifier.fillMaxWidth().clickable { open = f }.padding(vertical = 12.dp)) {
                        Text(f.path.removeSuffix(".gcode"), fontWeight = FontWeight.SemiBold)
                        Text("${Fmt.date(f.modified)} · ${Fmt.size(f.size)}", fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    HorizontalDivider(color = MaterialTheme.colorScheme.surfaceVariant)
                }
            }
        }
    }
    open?.let { f -> FileDialog(f, onClose = { open = null }, onChanged = { reload++ }) }
}

@Composable
private fun FileDialog(f: PrinterFile, onClose: () -> Unit, onChanged: () -> Unit) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    val printer by K2Client.state.collectAsState()
    val meta by produceState<FileMeta?>(null, f.path) { value = try { K2Client.fileMeta(f.path) } catch (_: Exception) { null } }
    val thumb by rememberServerBitmap(meta?.thumbnail)
    var confirm by remember { mutableStateOf<String?>(null) }
    val busy = printer?.busy == true

    AlertDialog(
        onDismissRequest = onClose,
        title = { Text(f.path.removeSuffix(".gcode"), fontSize = 17.sp) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                thumb?.let { Image(it.asImageBitmap(), null, Modifier.size(140.dp)); Spacer(Modifier.height(6.dp)) }
                val m = meta
                if (m == null) Text("Loading…") else {
                    Info("Est. time", Fmt.dur(m.estimatedSec))
                    Info("Filament", listOfNotNull(m.filamentGrams?.let { "%.1f g".format(it) }, m.filamentMm?.let { "%.2f m".format(it / 1000) }).joinToString(" · ").ifEmpty { "—" })
                    Info("Material", listOfNotNull(m.filamentType, m.filamentName).joinToString(" · ").ifEmpty { "—" })
                    Info("Layer height", m.layerHeight?.let { "$it mm" } ?: "—")
                    Info("Sliced by", m.slicer ?: "—")
                }
                if (busy) Text("The printer is busy, so you can't start this now.", color = Warn, fontSize = 13.sp)
            }
        },
        confirmButton = { TextButton(onClick = { confirm = "print" }, enabled = !busy) { Text("Print", fontWeight = FontWeight.Bold) } },
        dismissButton = {
            Row {
                TextButton(onClick = { confirm = "delete" }) { Text("Delete", color = Bad) }
                TextButton(onClick = onClose) { Text("Close") }
            }
        },
    )
    when (confirm) {
        "print" -> ConfirmDialog("Start print?", "Print ${f.path}? Make sure the bed is clear.", "Print",
            onConfirm = {
                scope.launch {
                    try { K2Client.post("/api/print/start", JSONObject().put("filename", f.path)); Toast.makeText(ctx, "Printing!", Toast.LENGTH_SHORT).show(); onClose() }
                    catch (e: Exception) { Toast.makeText(ctx, e.message ?: "Failed", Toast.LENGTH_LONG).show() }
                }
            }, onDismiss = { confirm = null })
        "delete" -> ConfirmDialog("Delete file?", "Delete ${f.path} from the printer? This can't be undone.", "Delete", danger = true,
            onConfirm = {
                scope.launch {
                    try { K2Client.delete("/api/files?filename=" + K2Client.enc(f.path)); onChanged(); onClose() }
                    catch (e: Exception) { Toast.makeText(ctx, e.message ?: "Failed", Toast.LENGTH_LONG).show() }
                }
            }, onDismiss = { confirm = null })
    }
}

@Composable
private fun Info(label: String, value: String) {
    Row {
        Text(label, color = MaterialTheme.colorScheme.onSurfaceVariant, fontSize = 13.sp, modifier = Modifier.weight(0.4f))
        Text(value, fontSize = 13.sp, modifier = Modifier.weight(0.6f))
    }
}
