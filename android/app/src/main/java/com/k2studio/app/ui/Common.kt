package com.k2studio.app.ui

import android.graphics.Bitmap
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.State
import androidx.compose.runtime.produceState
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.k2studio.app.K2Client

val Accent = Color(0xFF23B26D)
val Warn = Color(0xFFE0A526)
val Bad = Color(0xFFE0524A)

@Composable
fun K2Theme(content: @Composable () -> Unit) {
    val dark = isSystemInDarkTheme()
    val colors = if (dark) darkColorScheme(
        primary = Accent, onPrimary = Color.White,
        background = Color(0xFF0F1216), surface = Color(0xFF0F1216),
        surfaceContainer = Color(0xFF181C22), surfaceContainerHigh = Color(0xFF1F242B),
        surfaceVariant = Color(0xFF262C35), onSurfaceVariant = Color(0xFF8B95A3),
    ) else lightColorScheme(primary = Accent, onPrimary = Color.White)
    MaterialTheme(colorScheme = colors, content = content)
}

@Composable
fun SectionCard(title: String? = null, modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) {
    Card(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(16.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer),
    ) {
        Column(Modifier.padding(16.dp)) {
            if (title != null) {
                Text(
                    title.uppercase(), fontSize = 12.sp, fontWeight = FontWeight.SemiBold,
                    color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(bottom = 10.dp),
                )
            }
            content()
        }
    }
}

/** Load an image from the K2 Studio server (thumbnails). */
@Composable
fun rememberServerBitmap(path: String?): State<Bitmap?> = produceState<Bitmap?>(null, path) {
    value = path?.let { K2Client.bitmap(it) }
}

@Composable
fun ConfirmDialog(title: String, text: String, confirm: String, danger: Boolean = false, onConfirm: () -> Unit, onDismiss: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = { Text(text) },
        confirmButton = {
            TextButton(onClick = { onDismiss(); onConfirm() }) {
                Text(confirm, color = if (danger) Bad else MaterialTheme.colorScheme.primary, fontWeight = FontWeight.Bold)
            }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("No") } },
    )
}

fun parseColor(hex: String?): Color = try {
    if (hex == null) Color.Gray else Color(android.graphics.Color.parseColor(hex))
} catch (_: IllegalArgumentException) { Color.Gray }

fun Modifier.pill(color: Color) = this.background(color, RoundedCornerShape(50)).padding(horizontal = 10.dp, vertical = 3.dp)
