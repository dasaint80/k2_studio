package com.k2studio.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.k2studio.app.K2Client
import kotlinx.coroutines.launch

/** Shown when K2 Studio asks for a sign-in. Same account as the web app. */
@Composable
fun LoginScreen() {
    val prefs = K2Client.prefs
    val scope = rememberCoroutineScope()
    var lan by remember { mutableStateOf(prefs.lanUrl) }
    var user by remember { mutableStateOf(prefs.authUser ?: "") }
    var pass by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text("K2 Studio", fontWeight = FontWeight.Bold, fontSize = 26.sp, modifier = Modifier.padding(top = 32.dp))
        Text("Sign in with your K2 Studio account (the one you created in the web app).", color = MaterialTheme.colorScheme.onSurfaceVariant)
        OutlinedTextField(lan, { lan = it }, Modifier.fillMaxWidth(), label = { Text("Server address") }, singleLine = true)
        OutlinedTextField(user, { user = it }, Modifier.fillMaxWidth(), label = { Text("Username") }, singleLine = true)
        OutlinedTextField(
            pass, { pass = it }, Modifier.fillMaxWidth(), label = { Text("Password") }, singleLine = true,
            visualTransformation = PasswordVisualTransformation(), keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
        )
        error?.let { Text(it, color = Bad) }
        Button(
            onClick = {
                busy = true; error = null
                if (lan.trim().trimEnd('/') != prefs.lanUrl) { prefs.lanUrl = lan; K2Client.reconnect() }
                scope.launch {
                    try { K2Client.login(user.trim(), pass) } catch (e: Exception) { error = e.message ?: "Sign-in failed" }
                    busy = false
                }
            },
            enabled = !busy && user.isNotBlank() && pass.isNotEmpty(),
            modifier = Modifier.fillMaxWidth(),
        ) { Text(if (busy) "Signing in…" else "Sign in") }
        Text("Away from home? Set the Tailscale address in Settings after signing in.", fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}
