package com.habiz.app.sync

/**
 * Pure-Kotlin RFC 8259 JSON parser & serializer with zero Android runtime dependencies.
 * Allows both JVM unit tests and Android WorkManager code to share exact JSON behavior.
 */
object MiniJson {

    fun parseObject(json: String?): Map<String, Any?> {
        if (json.isNullOrBlank()) return emptyMap()
        val parsed = parse(json)
        @Suppress("UNCHECKED_CAST")
        return parsed as? Map<String, Any?> ?: emptyMap()
    }

    fun parseArray(json: String?): List<Any?> {
        if (json.isNullOrBlank()) return emptyList()
        val parsed = parse(json)
        @Suppress("UNCHECKED_CAST")
        return parsed as? List<Any?> ?: emptyList()
    }

    fun parse(json: String): Any? {
        val parser = Parser(json)
        val value = parser.readValue()
        parser.skipWhitespace()
        if (!parser.isEof()) {
            throw IllegalArgumentException("Unexpected trailing JSON content at index ${parser.pos}")
        }
        return value
    }

    fun stringify(value: Any?): String {
        val sb = StringBuilder()
        writeValue(sb, value)
        return sb.toString()
    }

    private fun writeValue(sb: StringBuilder, value: Any?) {
        when (value) {
            null -> sb.append("null")
            is Boolean -> sb.append(if (value) "true" else "false")
            is Byte, is Short, is Int, is Long -> sb.append(value.toString())
            is Number -> {
                val d = value.toDouble()
                if (!d.isFinite()) {
                    sb.append("null")
                } else {
                    val asLong = d.toLong()
                    if (d >= Long.MIN_VALUE.toDouble() && d <= Long.MAX_VALUE.toDouble() && d == asLong.toDouble() && !value.toString().contains('e', ignoreCase = true)) {
                        sb.append(asLong.toString())
                    } else {
                        sb.append(d.toString())
                    }
                }
            }
            is String -> writeString(sb, value)
            is Map<*, *> -> {
                sb.append('{')
                var first = true
                for ((k, v) in value.entries) {
                    if (k == null) continue
                    if (!first) sb.append(',')
                    first = false
                    writeString(sb, k.toString())
                    sb.append(':')
                    writeValue(sb, v)
                }
                sb.append('}')
            }
            is Iterable<*> -> {
                sb.append('[')
                var first = true
                for (item in value) {
                    if (!first) sb.append(',')
                    first = false
                    writeValue(sb, item)
                }
                sb.append(']')
            }
            is Array<*> -> {
                sb.append('[')
                var first = true
                for (item in value) {
                    if (!first) sb.append(',')
                    first = false
                    writeValue(sb, item)
                }
                sb.append(']')
            }
            else -> writeString(sb, value.toString())
        }
    }

    private fun writeString(sb: StringBuilder, str: String) {
        sb.append('"')
        for (i in 0 until str.length) {
            val ch = str[i]
            when (ch) {
                '"' -> sb.append("\\\"")
                '\\' -> sb.append("\\\\")
                '\b' -> sb.append("\\b")
                '\u000C' -> sb.append("\\f")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                else -> {
                    if (ch.code < 0x20) {
                        sb.append("\\u")
                        sb.append(ch.code.toString(16).padStart(4, '0'))
                    } else {
                        sb.append(ch)
                    }
                }
            }
        }
        sb.append('"')
    }

    private class Parser(private val src: String) {
        var pos = 0

        fun isEof(): Boolean = pos >= src.length

        fun skipWhitespace() {
            while (pos < src.length) {
                val c = src[pos]
                if (c == ' ' || c == '\n' || c == '\r' || c == '\t') {
                    pos++
                } else {
                    break
                }
            }
        }

        fun readValue(): Any? {
            skipWhitespace()
            if (isEof()) throw IllegalArgumentException("Unexpected end of JSON")
            return when (val c = src[pos]) {
                '{' -> readObject()
                '[' -> readArray()
                '"' -> readString()
                't' -> readLiteral("true", true)
                'f' -> readLiteral("false", false)
                'n' -> readLiteral("null", null)
                '-', in '0'..'9' -> readNumber()
                else -> throw IllegalArgumentException("Unexpected JSON char '$c' at index $pos")
            }
        }

        private fun readObject(): Map<String, Any?> {
            pos++ // '{'
            val map = LinkedHashMap<String, Any?>()
            skipWhitespace()
            if (!isEof() && src[pos] == '}') {
                pos++
                return map
            }
            while (true) {
                skipWhitespace()
                if (isEof() || src[pos] != '"') {
                    throw IllegalArgumentException("Expected object key at index $pos")
                }
                val key = readString()
                skipWhitespace()
                if (isEof() || src[pos] != ':') {
                    throw IllegalArgumentException("Expected ':' after key at index $pos")
                }
                pos++
                val value = readValue()
                map[key] = value
                skipWhitespace()
                if (isEof()) throw IllegalArgumentException("Unterminated JSON object")
                when (src[pos]) {
                    ',' -> pos++
                    '}' -> {
                        pos++
                        return map
                    }
                    else -> throw IllegalArgumentException("Expected ',' or '}' at index $pos")
                }
            }
        }

        private fun readArray(): List<Any?> {
            pos++ // '['
            val list = ArrayList<Any?>()
            skipWhitespace()
            if (!isEof() && src[pos] == ']') {
                pos++
                return list
            }
            while (true) {
                list.add(readValue())
                skipWhitespace()
                if (isEof()) throw IllegalArgumentException("Unterminated JSON array")
                when (src[pos]) {
                    ',' -> pos++
                    ']' -> {
                        pos++
                        return list
                    }
                    else -> throw IllegalArgumentException("Expected ',' or ']' at index $pos")
                }
            }
        }

        private fun readString(): String {
            pos++ // opening '"'
            val sb = StringBuilder()
            while (pos < src.length) {
                val c = src[pos++]
                when (c) {
                    '"' -> return sb.toString()
                    '\\' -> {
                        if (isEof()) throw IllegalArgumentException("Unterminated escape sequence")
                        val esc = src[pos++]
                        when (esc) {
                            '"' -> sb.append('"')
                            '\\' -> sb.append('\\')
                            '/' -> sb.append('/')
                            'b' -> sb.append('\b')
                            'f' -> sb.append('\u000C')
                            'n' -> sb.append('\n')
                            'r' -> sb.append('\r')
                            't' -> sb.append('\t')
                            'u' -> {
                                if (pos + 4 > src.length) throw IllegalArgumentException("Invalid unicode escape")
                                val hex = src.substring(pos, pos + 4)
                                pos += 4
                                sb.append(hex.toInt(16).toChar())
                            }
                            else -> throw IllegalArgumentException("Invalid escape '\\$esc'")
                        }
                    }
                    else -> sb.append(c)
                }
            }
            throw IllegalArgumentException("Unterminated JSON string")
        }

        private fun readLiteral(expected: String, value: Any?): Any? {
            if (!src.startsWith(expected, pos)) {
                throw IllegalArgumentException("Expected '$expected' at index $pos")
            }
            pos += expected.length
            return value
        }

        private fun readNumber(): Number {
            val start = pos
            if (src[pos] == '-') pos++
            if (isEof() || src[pos] !in '0'..'9') {
                throw IllegalArgumentException("Invalid JSON number at index $start")
            }
            while (pos < src.length && src[pos] in '0'..'9') pos++
            var isFloat = false
            if (pos < src.length && src[pos] == '.') {
                isFloat = true
                pos++
                if (isEof() || src[pos] !in '0'..'9') {
                    throw IllegalArgumentException("Invalid decimal fraction at index $pos")
                }
                while (pos < src.length && src[pos] in '0'..'9') pos++
            }
            if (pos < src.length && (src[pos] == 'e' || src[pos] == 'E')) {
                isFloat = true
                pos++
                if (pos < src.length && (src[pos] == '+' || src[pos] == '-')) pos++
                if (isEof() || src[pos] !in '0'..'9') {
                    throw IllegalArgumentException("Invalid exponent at index $pos")
                }
                while (pos < src.length && src[pos] in '0'..'9') pos++
            }
            val token = src.substring(start, pos)
            return if (isFloat) {
                token.toDouble()
            } else {
                token.toLongOrNull() ?: token.toDouble()
            }
        }
    }
}
