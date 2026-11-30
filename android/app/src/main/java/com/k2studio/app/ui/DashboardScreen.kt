package com.k2studio.app.ui

import androidx.compose.foundation.Image
import androidx.compose.material3.Icon
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.DropdownMenu
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.Icons
import androidx.compose.foundation.clickable
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import android.widget.Toast
import com.k2studio.app.Fmt
import com.k2studio.app.K2Client
import com.k2studio.app.Link
import com.k2studio.app.PrinterState
import com.k2studio.app.Slot
import kotlinx.coroutines.launch
import org.json.JSONObject

@Composable
fun DashboardScreen() {
    val state by K2Client.state.collectAsState()
    val link by K2Client.link.collectAsState()
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Header(state, link)
        val s = state
        if (s == null) {
            SectionCard {
                Text(if (link == Link.Offline) "Can't reach K2 Studio. Check you're on home Wi-Fi or Tailscale, and the address in Settings." else "Connecting…")
            }
            return@Column
        }
        JobCard(s)
        TempsCard(s)
        FilamentCard(s)
    }
}

@Composable
private fun Header(s: PrinterState?, link: Link) {
    val printers by K2Client.printers.collectAsState()
    val current by K2Client.current.collectAsState()
    val all by K2Client.states.collectAsState()
    var open by remember { mutableStateOf(false) }
    val name = printers.find { it.id == current }?.name ?: s?.name ?: "K2 Studio"
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        // Printer picker (only a menu when K2 Studio manages more than one printer).
        Box(Modifier.weight(1f)) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = if (printers.size > 1) Modifier.clickable { open = true } else Modifier,
            ) {
                Text(name, fontWeight = FontWeight.Bold, fontSize = 20.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (printers.size > 1) Icon(Icons.Filled.ArrowDropDown, contentDescription = "Choose printer")
            }
            DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
                printers.forEach { p ->
                    val ps = all[p.id]
                    DropdownMenuItem(
                        text = { Text("${p.name}  ·  ${ps?.let { if (it.connected) it.statusText else "offline" } ?: "…"}") },
                        onClick = { open = false; K2Client.select(p.id) },
                    )
                }
            }
        }
        val (text, color) = when {
            link != Link.Online -> (if (link == Link.Connecting) "connecting…" else "server offline") to Bad
            s?.connected == false -> "offline" to Bad
            s != null -> s.statusText to Accent
            else -> "…" to Warn
        }
        Text(text, fontSize = 12.sp, color = color, modifier = Modifier.pill(color.copy(alpha = 0.15f)))
    }
}

@Composable
private fun JobCard(s: PrinterState) {
    val ctx = LocalContext.current
    val printers by K2Client.printers.collectAsState()
    val current by K2Client.current.collectAsState()
    val caps = printers.find { it.id == current }?.caps ?: com.k2studio.app.Caps()
    val scope = rememberCoroutineScope()
    var confirm by remember { mutableStateOf<String?>(null) }
    val thumb by rememberServerBitmap(s.thumbnail)

    fun firmwareRestart() = scope.launch {
        try {
            K2Client.post("/api/printer/firmware-restart")
            Toast.makeText(ctx, "Firmware restarting…", Toast.LENGTH_LONG).show()
        } catch (e: Exception) { Toast.makeText(ctx, e.message ?: "Failed", Toast.LENGTH_LONG).show() }
    }

    fun act(action: String, body: JSONObject = JSONObject()) = scope.launch {
        try { K2Client.post("/api/print/$action", body); Toast.makeText(ctx, "Sent", Toast.LENGTH_SHORT).show() }
        catch (e: Exception) { Toast.makeText(ctx, e.message ?: "Failed", Toast.LENGTH_LONG).show() }
    }

    SectionCard {
        Row(verticalAlignment = Alignment.CenterVertically) {
            thumb?.let {
                Image(it.asImageBitmap(), null, Modifier.size(76.dp).background(MaterialTheme.colorScheme.background, RoundedCornerShape(10.dp)))
                Spacer(Modifier.width(12.dp))
            }
            Column(Modifier.weight(1f)) {
                Text(s.statusText, fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Text(s.displayName, fontWeight = FontWeight.SemiBold, fontSize = 17.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                if (s.layer != null && s.totalLayers != null) Text("Layer ${s.layer} / ${s.totalLayers}", fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        Spacer(Modifier.height(12.dp))
        LinearProgressIndicator(
            progress = { if (s.busy || s.status == "complete") (s.progress ?: 0) / 100f else 0f },
            modifier = Modifier.fillMaxWidth().height(8.dp),
            color = Accent,
            trackColor = MaterialTheme.colorScheme.surfaceVariant,
            drawStopIndicator = {},
        )
        Spacer(Modifier.height(12.dp))
        Row(Modifier.fillMaxWidth()) {
            Stat("Progress", s.progress?.let { "$it%" } ?: "—", Modifier.weight(1f))
            Stat("Elapsed", Fmt.dur(s.elapsedSec), Modifier.weight(1f))
            Stat("Left", if (s.busy) Fmt.dur(s.remainingSec) else "—", Modifier.weight(1f))
            Stat("Done at", if (s.busy && s.remainingSec != null) Fmt.clockIn(s.remainingSec) else "—", Modifier.weight(1f))
        }
        s.error?.let {
            Spacer(Modifier.height(10.dp))
            Text("Printer error ${it.code}${it.message?.let { m -> ": $m" } ?: ""}", color = Bad, modifier = Modifier.pill(Bad.copy(alpha = 0.15f)))
        }
        Spacer(Modifier.height(12.dp))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (s.status == "paused") Button(onClick = { act("resume") }) { Text("Resume") }
            else OutlinedButton(onClick = { confirm = "pause" }, enabled = s.status == "printing") { Text("Pause") }
            Button(
                onClick = { confirm = "cancel" }, enabled = s.busy,
                colors = ButtonDefaults.buttonColors(containerColor = Bad.copy(alpha = 0.2f), contentColor = Bad),
            ) { Text("Cancel") }
            if (caps.light) OutlinedButton(onClick = { act("light", JSONObject().put("on", s.light != true)) }) { Text(if (s.light == true) "Light off" else "Light on") }
        }
        if (caps.firmwareRestart) TextButton(onClick = { confirm = "firmware" }, enabled = !s.busy && s.connected) {
            Text(if (s.busy) "Restart firmware (not while printing)" else "Restart firmware…")
        }
    }
    when (confirm) {
        "pause" -> ConfirmDialog("Pause print?", "Pause ${s.displayName}?", "Pause", onConfirm = { act("pause") }, onDismiss = { confirm = null })
        "firmware" -> ConfirmDialog(
            "Restart firmware?",
            "Restarts Klipper and the printer's boards (about 15 s). It's the usual fix after a printer error. A full reboot needs the power switch.",
            "Restart firmware",
            onConfirm = { firmwareRestart() },
            onDismiss = { confirm = null },
        )
        "cancel" -> ConfirmDialog("Cancel print?", "Cancel ${s.displayName}? This can't be undone.", "Cancel print", danger = true, onConfirm = { act("cancel") }, onDismiss = { confirm = null })
    }
}

@Composable
private fun Stat(label: String, value: String, modifier: Modifier) {
    Column(modifier) {
        Text(label, fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(value, fontWeight = FontWeight.SemiBold, fontSize = 15.sp)
    }
}

@Composable
private fun TempsCard(s: PrinterState) {
    SectionCard("Temperatures") {
        Row(Modifier.fillMaxWidth()) {
            TempCell("Nozzle", Fmt.temp(s.nozzle.temp), s.nozzle.target?.takeIf { it > 0 }?.let { "→ ${Math.round(it)}°" } ?: "off", Modifier.weight(1f))
            TempCell("Bed", Fmt.temp(s.bed.temp), s.bed.target?.takeIf { it > 0 }?.let { "→ ${Math.round(it)}°" } ?: "off", Modifier.weight(1f))
            TempCell("Chamber", Fmt.temp(s.chamber.temp), s.chamber.target?.takeIf { it > 0 }?.let { "→ ${Math.round(it)}°" } ?: "passive", Modifier.weight(1f))
        }
        val extra = buildList {
            s.speedMmS?.let { add("${Math.round(it)} mm/s") }
            s.fanModel?.let { add("part fan $it%") }
            if (s.busy && s.usedMaterialMm != null) add("used ${"%.2f".format(s.usedMaterialMm / 1000)} m" + (s.jobFilamentMm?.let { " of ${"%.2f".format(it / 1000)} m" } ?: ""))
        }
        if (extra.isNotEmpty()) {
            Spacer(Modifier.height(10.dp))
            Text(extra.joinToString(" · "), fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

@Composable
private fun TempCell(label: String, value: String, target: String, modifier: Modifier) {
    Column(modifier) {
        Text(label, fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Text(value, fontWeight = FontWeight.Bold, fontSize = 24.sp)
        Text(target, fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
private fun FilamentCard(s: PrinterState) {
    val cfs = s.boxes.filter { it.kind == "cfs" }
    SectionCard("Filament") {
        if (cfs.isNotEmpty()) {
            Text(cfs.joinToString(" · ") { "${it.name}: ${it.humidity?.let { h -> "${Math.round(h)}% RH" } ?: "?"}, ${Fmt.temp(it.temp)}C" },
                fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(bottom = 8.dp))
        }
        s.slots.forEach { SlotRow(it) }
        if (s.slots.isEmpty()) Text("No CFS data yet.", color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
private fun SlotRow(x: Slot) {
    Row(Modifier.fillMaxWidth().padding(vertical = 7.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(
            Modifier.size(22.dp).background(if (x.loaded) parseColor(x.color) else MaterialTheme.colorScheme.surfaceVariant, CircleShape)
                .border(2.dp, if (x.active) Accent else MaterialTheme.colorScheme.surfaceVariant, CircleShape),
        )
        Spacer(Modifier.width(10.dp))
        Column(Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(x.label, fontWeight = FontWeight.Bold)
                Spacer(Modifier.width(6.dp))
                Text(if (x.loaded) (x.name ?: x.type ?: "").substringBefore(" @") else "empty", fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    color = if (x.loaded) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant)
                if (x.active) { Spacer(Modifier.width(6.dp)); Text("in use", fontSize = 11.sp, color = Accent) }
            }
            if (x.loaded) {
                val frac = when {
                    x.remainingGrams != null && (x.spoolGrams ?: 0) > 0 -> x.remainingGrams.toFloat() / x.spoolGrams!!
                    x.percent != null -> x.percent / 100f
                    else -> 0f
                }.coerceIn(0f, 1f)
                LinearProgressIndicator(
                    progress = { frac },
                    modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp).height(5.dp),
                    color = when { (x.remainingGrams ?: 999) < 50 -> Bad; frac < 0.2f -> Warn; else -> Accent },
                    trackColor = MaterialTheme.colorScheme.surfaceVariant,
                    drawStopIndicator = {},
                )
                val left = x.remainingGrams?.let { "~$it g · ${x.remainingMeters} m" } ?: "—"
                val src = if (x.tracked) "tracked" else if (x.percent != null) "printer ${x.percent}%" else "estimate"
                Text("$left ($src)", fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                when (x.jobEnough) {
                    true -> Text("✓ enough for this job (+${x.jobSpareGrams} g)", fontSize = 12.sp, color = Accent)
                    false -> Text("✗ short by ${-(x.jobSpareGrams ?: 0)} g for this job", fontSize = 12.sp, color = Bad, fontWeight = FontWeight.Bold)
                    null -> {}
                }
            }
        }
    }
}
