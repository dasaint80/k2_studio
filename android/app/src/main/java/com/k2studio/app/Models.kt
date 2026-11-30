package com.k2studio.app

import org.json.JSONArray
import org.json.JSONObject

data class Temp(val temp: Double?, val target: Double?)

data class Slot(
    val key: String,
    val label: String,
    val boxName: String?,
    val loaded: Boolean,
    val active: Boolean,
    val type: String?,
    val name: String?,
    val color: String?,
    val percent: Int?,
    val remainingGrams: Int?,
    val remainingMeters: Int?,
    val spoolGrams: Int?,
    val tracked: Boolean,
    val jobNeedGrams: Int?,
    val jobEnough: Boolean?,
    val jobSpareGrams: Int?,
)

data class Box(val kind: String, val name: String, val humidity: Double?, val temp: Double?)

data class PrinterError(val code: Int, val message: String?)

data class PrinterState(
    val id: String?,
    val name: String?,
    val connected: Boolean,
    val hostname: String?,
    val status: String,
    val file: String?,
    val printId: String?,
    val progress: Int?,
    val layer: Int?,
    val totalLayers: Int?,
    val elapsedSec: Long?,
    val remainingSec: Long?,
    val nozzle: Temp,
    val bed: Temp,
    val chamber: Temp,
    val fanModel: Int?,
    val speedMmS: Double?,
    val light: Boolean?,
    val error: PrinterError?,
    val usedMaterialMm: Double?,
    val jobFilamentMm: Double?,
    val jobFilamentGrams: Double?,
    val thumbnail: String?,
    val slots: List<Slot>,
    val boxes: List<Box>,
) {
    val busy get() = status == "printing" || status == "paused"
    val statusText get() = when (status) {
        "printing" -> "Printing"
        "paused" -> "Paused"
        "complete" -> "Finished"
        "standby", "idle" -> "Idle"
        "cancelled" -> "Cancelled"
        "error" -> "Error"
        else -> status.replaceFirstChar { it.uppercase() }
    }
    val displayName get() = file?.removeSuffix(".gcode") ?: "No job"

    companion object {
        fun parse(o: JSONObject): PrinterState {
            val job = o.optJSONObject("job")
            val err = o.optJSONObject("error")
            val speed = o.optJSONObject("speed")
            val fans = o.optJSONObject("fans")
            return PrinterState(
                id = o.str("id"),
                name = o.str("name"),
                connected = o.optBoolean("connected"),
                hostname = o.str("hostname"),
                status = o.str("status") ?: "unknown",
                file = o.str("file"),
                printId = o.str("printId"),
                progress = o.int("progress"),
                layer = o.int("layer"),
                totalLayers = o.int("totalLayers"),
                elapsedSec = o.long("elapsedSec"),
                remainingSec = o.long("remainingSec"),
                nozzle = temp(o.optJSONObject("nozzle")),
                bed = temp(o.optJSONObject("bed")),
                chamber = temp(o.optJSONObject("chamber")),
                fanModel = fans?.int("model"),
                speedMmS = speed?.dbl("mmPerSec"),
                light = if (o.isNull("light") || !o.has("light")) null else o.optBoolean("light"),
                error = err?.let { PrinterError(it.optInt("code"), it.str("message")) },
                usedMaterialMm = o.dbl("usedMaterialMm"),
                jobFilamentMm = job?.dbl("filamentMm"),
                jobFilamentGrams = job?.dbl("filamentGrams"),
                thumbnail = job?.str("thumbnail"),
                slots = o.optJSONArray("slots").objects().map { s ->
                    val j = s.optJSONObject("job")
                    Slot(
                        key = s.str("key") ?: "",
                        label = s.str("label") ?: "?",
                        boxName = s.str("boxName"),
                        loaded = s.optBoolean("loaded"),
                        active = s.optBoolean("active"),
                        type = s.str("type"),
                        name = s.str("name"),
                        color = s.str("color"),
                        percent = s.int("percent"),
                        remainingGrams = s.int("remainingGrams"),
                        remainingMeters = s.int("remainingMeters"),
                        spoolGrams = s.int("spoolGrams"),
                        tracked = s.optBoolean("tracked"),
                        jobNeedGrams = j?.int("needGrams"),
                        jobEnough = j?.let { if (it.has("enough")) it.optBoolean("enough") else null },
                        jobSpareGrams = j?.int("spareGrams"),
                    )
                },
                boxes = o.optJSONArray("boxes").objects().map { b ->
                    Box(b.str("kind") ?: "", b.str("name") ?: "", b.dbl("humidity"), b.dbl("temp"))
                },
            )
        }

        private fun temp(o: JSONObject?) = Temp(o?.dbl("temp"), o?.dbl("target"))
    }
}

data class Caps(val light: Boolean = true, val firmwareRestart: Boolean = true, val pause: Boolean = true, val cancel: Boolean = true)

/** A printer K2 Studio manages (from /api/info "printers" or the live "printers" message). */
data class PrinterInfo(val id: String, val name: String, val type: String, val isDefault: Boolean, val cameraKind: String?, val caps: Caps) {
    companion object {
        fun parse(o: JSONObject): PrinterInfo {
            val c = o.optJSONObject("capabilities")
            return PrinterInfo(
                id = o.optString("id"), name = o.str("name") ?: o.optString("id"), type = o.optString("type"),
                isDefault = o.optBoolean("isDefault"), cameraKind = o.optJSONObject("camera")?.str("kind"),
                caps = Caps(
                    light = c?.optBoolean("light", true) ?: true,
                    firmwareRestart = c?.optBoolean("firmwareRestart", true) ?: true,
                    pause = c?.optBoolean("pause", true) ?: true,
                    cancel = c?.optBoolean("cancel", true) ?: true,
                ),
            )
        }
    }
}

data class PrinterFile(val path: String, val modified: Double, val size: Long)

data class FileMeta(
    val slicer: String?,
    val estimatedSec: Long?,
    val filamentMm: Double?,
    val filamentGrams: Double?,
    val layerHeight: Double?,
    val objectHeight: Double?,
    val filamentType: String?,
    val filamentName: String?,
    val thumbnail: String?,
) {
    companion object {
        fun parse(o: JSONObject) = FileMeta(
            slicer = o.str("slicer"),
            estimatedSec = o.dbl("estimated_time")?.toLong(),
            filamentMm = o.dbl("filament_total"),
            filamentGrams = o.dbl("filament_weight_total"),
            layerHeight = o.dbl("layer_height"),
            objectHeight = o.dbl("object_height"),
            filamentType = o.str("filament_type"),
            filamentName = o.str("filament_name"),
            thumbnail = o.str("thumbnail"),
        )
    }
}

// ---- JSON helpers: org.json returns "" / 0 for missing values; we want nulls. ----
fun JSONObject.str(k: String): String? = if (has(k) && !isNull(k)) optString(k).ifEmpty { null } else null
fun JSONObject.dbl(k: String): Double? = if (has(k) && !isNull(k)) optDouble(k).takeIf { !it.isNaN() } else null
fun JSONObject.int(k: String): Int? = dbl(k)?.toInt()
fun JSONObject.long(k: String): Long? = dbl(k)?.toLong()
fun JSONArray?.objects(): List<JSONObject> =
    if (this == null) emptyList() else (0 until length()).mapNotNull { optJSONObject(it) }
