package com.afshar.spotifysessionobserver

/**
 * Minimal JSON object writer used by the exported NDJSON contract.
 *
 * Kept dependency-free and Android-free so the exact wire format is covered by
 * plain JVM tests. Keys keep insertion order, `null` values are omitted, and a
 * nested object with no surviving members is omitted entirely. That gives one
 * deterministic representation for "Spotify did not send this extra" instead of
 * mixing `null` and absent keys.
 */
class JsonObjectBuilder {

    private val entries = LinkedHashMap<String, String>()

    val isEmpty: Boolean get() = entries.isEmpty()

    fun string(key: String, value: String?): JsonObjectBuilder = apply {
        if (value != null) entries[key] = JsonText.quote(value)
    }

    fun long(key: String, value: Long?): JsonObjectBuilder = apply {
        if (value != null) entries[key] = value.toString()
    }

    fun int(key: String, value: Int?): JsonObjectBuilder = apply {
        if (value != null) entries[key] = value.toString()
    }

    fun boolean(key: String, value: Boolean?): JsonObjectBuilder = apply {
        if (value != null) entries[key] = value.toString()
    }

    fun nested(key: String, value: JsonObjectBuilder?): JsonObjectBuilder = apply {
        if (value != null && !value.isEmpty) entries[key] = value.toJson()
    }

    /** Adds a flat string map, ordered by key so exports diff cleanly. */
    fun stringMap(key: String, values: Map<String, String>): JsonObjectBuilder = apply {
        if (values.isNotEmpty()) {
            val builder = JsonObjectBuilder()
            values.toSortedMap().forEach { (name, value) -> builder.string(name, value) }
            entries[key] = builder.toJson()
        }
    }

    fun toJson(): String =
        entries.entries.joinToString(separator = ",", prefix = "{", postfix = "}") { (key, value) ->
            JsonText.quote(key) + ":" + value
        }
}

/** JSON string quoting for [JsonObjectBuilder]. */
object JsonText {

    /**
     * Escapes the characters that would break a single-line JSON record. Control
     * characters are escaped too, so a track title with a line separator cannot
     * split one event across two NDJSON lines.
     */
    fun quote(value: String): String = buildString(value.length + 2) {
        append('"')
        value.forEach { char ->
            when (char) {
                '"' -> append("\\\"")
                '\\' -> append("\\\\")
                '\n' -> append("\\n")
                '\r' -> append("\\r")
                '\t' -> append("\\t")
                '\b' -> append("\\b")
                '\u000C' -> append("\\f")
                else -> if (char.code < 0x20) {
                    append("\\u")
                    append(char.code.toString(16).padStart(4, '0'))
                } else {
                    append(char)
                }
            }
        }
        append('"')
    }
}
