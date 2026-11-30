package com.k2studio.app

import android.content.Context
import android.content.SharedPreferences

/** App settings. Two server addresses: home network first, then Tailscale for away from home. */
class Prefs(context: Context) {
    private val p: SharedPreferences = context.getSharedPreferences("k2studio", Context.MODE_PRIVATE)

    var lanUrl: String
        // K2 Studio moved from HomeAI (.117) to its own LXC (.231); upgrade the old default.
        get() = p.getString("lanUrl", DEFAULT_LAN)!!.let { if (it == OLD_LAN) DEFAULT_LAN else it }
        set(v) = p.edit().putString("lanUrl", v.trim().trimEnd('/')).apply()

    var remoteUrl: String
        get() = p.getString("remoteUrl", DEFAULT_REMOTE)!!
        set(v) = p.edit().putString("remoteUrl", v.trim().trimEnd('/')).apply()

    /** Sign-in token from K2 Studio (sent as "Authorization: Bearer"). */
    var authToken: String?
        get() = p.getString("authToken", null)
        set(v) = p.edit().putString("authToken", v).apply()
    var authUser: String?
        get() = p.getString("authUser", null)
        set(v) = p.edit().putString("authUser", v).apply()

    /** Printer shown in the app (K2 Studio can manage several). */
    var printerId: String?
        get() = p.getString("printerId", null)
        set(v) = p.edit().putString("printerId", v).apply()

    var liveNotification: Boolean
        get() = p.getBoolean("liveNotification", true)
        set(v) = p.edit().putBoolean("liveNotification", v).apply()

    var milestones: Boolean
        get() = p.getBoolean("milestones", true)
        set(v) = p.edit().putBoolean("milestones", v).apply()

    /** Last state seen by the background check, to detect "finished" while the app was closed. */
    var lastStatus: String?
        get() = p.getString("lastStatus", null)
        set(v) = p.edit().putString("lastStatus", v).apply()
    var lastFile: String?
        get() = p.getString("lastFile", null)
        set(v) = p.edit().putString("lastFile", v).apply()
    /** {printerId: {status, file, progress}} from the last background check. */
    var lastByPrinter: String?
        get() = p.getString("lastByPrinter", null)
        set(v) = p.edit().putString("lastByPrinter", v).apply()
    var lastProgress: Int
        get() = p.getInt("lastProgress", 0)
        set(v) = p.edit().putInt("lastProgress", v).apply()

    fun urls(): List<String> = listOf(lanUrl, remoteUrl).filter { it.startsWith("http") }.distinct()

    companion object {
        const val DEFAULT_LAN = "http://192.168.68.231:8484"
        private const val OLD_LAN = "http://192.168.68.117:8484"
        // Left empty so no tailnet name ends up in the (maybe public) repo; set it in Settings.
        const val DEFAULT_REMOTE = ""
    }
}
