package com.k2studio.app.ui

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.k2studio.app.BuildConfig
import com.k2studio.app.K2Client
import com.k2studio.app.PrintMonitorService
import kotlinx.coroutines.launch

@Composable
fun SettingsScreen() {
    val ctx = LocalContext.current
    val prefs = K2Client.prefs
    val scope = rememberCoroutineScope()
    var lan by remember { mutableStateOf(prefs.lanUrl) }
    var remote by remember { mutableStateOf(prefs.remoteUrl) }
    var live by remember { mutableStateOf(prefs.liveNotification) }
    var milestones by remember { mutableStateOf(prefs.milestones) }
    var test by remember { mutableStateOf<String?>(null) }

    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(14.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        Text("Settings", style = MaterialTheme.typography.titleLarge)
        SectionCard("K2 Studio server") {
            OutlinedTextField(lan, { lan = it }, Modifier.fillMaxWidth(), label = { Text("Home network") }, singleLine = true)
            OutlinedTextField(remote, { remote = it }, Modifier.fillMaxWidth().padding(top = 8.dp), label = { Text("Away (Tailscale), optional") },
                placeholder = { Text("http://homeai.<tailnet>.ts.net:8484") }, singleLine = true)
            Text("The app tries the home address first, then the Tailscale one.", fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(top = 6.dp))
            Row(Modifier.padding(top = 10.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Button(onClick = {
                    prefs.lanUrl = lan; prefs.remoteUrl = remote
                    K2Client.reconnect()
                    test = "Testing…"
                    scope.launch { test = K2Client.resolveBase()?.let { "✓ Connected to $it" } ?: "✗ Neither address answered" }
                }) { Text("Save & test") }
                test?.let { Text(it, fontSize = 13.sp) }
            }
        }
        SectionCard("Notifications") {
            Toggle("Live progress while printing", "Keeps a connection open and shows progress in the notification shade. Ends when the print finishes.", live) {
                live = it; prefs.liveNotification = it
                if (!it) PrintMonitorService.stop(ctx)
            }
            Toggle("25 / 50 / 75 % alerts", "Finished, paused, error and low-filament alerts are always on.", milestones) {
                milestones = it; prefs.milestones = it
            }
            Text("When the app is closed, Android only lets it check every ~15 minutes, so alerts can be up to 15 minutes late. Home Assistant alerts are instant.",
                fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        SectionCard("Account") {
            Text("Signed in as ${prefs.authUser ?: "?"}", fontSize = 13.sp)
            OutlinedButton(onClick = { scope.launch { K2Client.logout() } }, modifier = Modifier.padding(top = 8.dp)) { Text("Sign out") }
        }
        SectionCard("More") {
            Text("Slicing, filament profiles, import/export and settings are in the full web app.", fontSize = 13.sp)
            OutlinedButton(onClick = {
                val base = K2Client.baseUrl ?: prefs.lanUrl
                ctx.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(base)))
            }, modifier = Modifier.padding(top = 8.dp)) { Text("Open K2 Studio in the browser") }
        }
        Text("K2 Studio for Android ${BuildConfig.VERSION_NAME}", fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
private fun Toggle(title: String, sub: String, value: Boolean, onChange: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(title)
            Text(sub, fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Switch(value, onChange)
    }
}
