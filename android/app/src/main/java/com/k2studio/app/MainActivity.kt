package com.k2studio.app

import android.Manifest
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Dashboard
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.Videocam
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.k2studio.app.ui.CameraScreen
import com.k2studio.app.ui.DashboardScreen
import com.k2studio.app.ui.FilesScreen
import com.k2studio.app.ui.K2Theme
import com.k2studio.app.ui.SettingsScreen
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    private val askNotifications = registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        if (Build.VERSION.SDK_INT >= 33 && !Notifications.canPost(this)) {
            askNotifications.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
        // Live connection while the app is visible; start the background monitor when a print is running.
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                K2Client.acquire()
                try {
                    K2Client.states.collect { all ->
                        if (all.values.any { it.busy } && !PrintMonitorService.running) PrintMonitorService.start(this@MainActivity)
                    }
                } finally {
                    K2Client.release()
                }
            }
        }
        setContent {
            K2Theme {
                val needsLogin by K2Client.needsLogin.collectAsState()
                if (needsLogin || K2Client.prefs.authToken == null && needsLogin) com.k2studio.app.ui.LoginScreen() else App()
            }
        }
    }
}

private enum class Tab(val label: String) { Dashboard("Printer"), Camera("Camera"), Files("Files"), Settings("Settings") }

@Composable
private fun App() {
    var tab by rememberSaveable { mutableIntStateOf(0) }
    Scaffold(
        bottomBar = {
            NavigationBar {
                Tab.entries.forEachIndexed { i, t ->
                    NavigationBarItem(
                        selected = tab == i,
                        onClick = { tab = i },
                        icon = {
                            Icon(
                                when (t) {
                                    Tab.Dashboard -> Icons.Filled.Dashboard
                                    Tab.Camera -> Icons.Filled.Videocam
                                    Tab.Files -> Icons.Filled.Folder
                                    Tab.Settings -> Icons.Filled.Settings
                                },
                                contentDescription = t.label,
                            )
                        },
                        label = { Text(t.label) },
                    )
                }
            }
        },
    ) { pad ->
        Box(Modifier.fillMaxSize().padding(pad)) {
            when (Tab.entries[tab]) {
                Tab.Dashboard -> DashboardScreen()
                Tab.Camera -> CameraScreen()
                Tab.Files -> FilesScreen()
                Tab.Settings -> SettingsScreen()
            }
        }
    }
}
