package work.tbruce.agymobile.tsnet

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SavedTargetsCodecTest {

    private class InMemoryKeyValueStorage : KeyValueStorage {
        val strings = LinkedHashMap<String, String>()
        val booleans = LinkedHashMap<String, Boolean>()

        override fun getString(key: String): String? = strings[key]

        override fun getBoolean(key: String, defaultValue: Boolean): Boolean =
            booleans[key] ?: defaultValue

        override fun edit(block: KeyValueEditor.() -> Unit) {
            object : KeyValueEditor {
                override fun putString(key: String, value: String) {
                    strings[key] = value
                }

                override fun putBoolean(key: String, value: Boolean) {
                    booleans[key] = value
                }

                override fun remove(key: String) {
                    strings.remove(key)
                    booleans.remove(key)
                }
            }.apply(block)
        }
    }

    @Test
    fun displayName_usesTrimmedAliasOrShortHostnameFallback() {
        val withAlias = SavedTarget(
            origin = "https://workstation.tail00000.ts.net:8443",
            host = "workstation.tail00000.ts.net:8443",
            alias = "  Office Mac  ",
            lastConnectedAtMs = 1000L
        )
        assertEquals("Office Mac", withAlias.displayName)

        val withoutAlias = SavedTarget(
            origin = "https://workstation.tail00000.ts.net:8443",
            host = "workstation.tail00000.ts.net:8443",
            alias = "   ",
            lastConnectedAtMs = 1000L
        )
        assertEquals("workstation", withoutAlias.displayName)

        val singleLabelHost = SavedTarget(
            origin = "https://devbox:8443",
            host = "devbox:8443"
        )
        assertEquals("devbox", singleLabelHost.displayName)

        val emptyFallback = SavedTarget(
            origin = "https://:8443",
            host = ":8443"
        )
        assertEquals(":8443", emptyFallback.displayName)
    }

    @Test
    fun encodeAndDecode_roundTripsSortedByRecency() {
        val input = listOf(
            SavedTarget(
                origin = "https://laptop.tail00000.ts.net:8443",
                host = "laptop.tail00000.ts.net:8443",
                alias = "Travel Laptop",
                lastConnectedAtMs = 1_000L
            ),
            SavedTarget(
                origin = "https://studio.tail00000.ts.net:8444",
                host = "studio.tail00000.ts.net:8444",
                alias = "Home Studio",
                lastConnectedAtMs = 5_000L
            ),
            SavedTarget(
                origin = "https://mini.tail00000.ts.net:8443",
                host = "mini.tail00000.ts.net:8443",
                alias = "",
                lastConnectedAtMs = 3_000L
            )
        )

        val json = SavedTargetsCodec.encode(input)
        val decoded = SavedTargetsCodec.decode(json)

        assertEquals(3, decoded.size)
        assertEquals("https://studio.tail00000.ts.net:8444", decoded[0].origin)
        assertEquals("Home Studio", decoded[0].alias)
        assertEquals(5_000L, decoded[0].lastConnectedAtMs)

        assertEquals("https://mini.tail00000.ts.net:8443", decoded[1].origin)
        assertEquals("mini", decoded[1].displayName)
        assertEquals(3_000L, decoded[1].lastConnectedAtMs)

        assertEquals("https://laptop.tail00000.ts.net:8443", decoded[2].origin)
        assertEquals("Travel Laptop", decoded[2].alias)
        assertEquals(1_000L, decoded[2].lastConnectedAtMs)
    }

    @Test
    fun decode_resilientToCorruptJsonAndPartialEntries() {
        assertEquals(emptyList<SavedTarget>(), SavedTargetsCodec.decode(null))
        assertEquals(emptyList<SavedTarget>(), SavedTargetsCodec.decode(""))
        assertEquals(emptyList<SavedTarget>(), SavedTargetsCodec.decode("{not-an-array"))
        assertEquals(emptyList<SavedTarget>(), SavedTargetsCodec.decode("{{{corrupt"))

        val partialJson = """
            [
              "unexpected-string",
              {"origin": "", "host": "empty.tail00000.ts.net"},
              {"origin": "https://valid-a.tail00000.ts.net:8443/", "lastConnectedAtMs": 200},
              {"origin": "https://VALID-A.tail00000.ts.net:8443", "host": "valid-a.tail00000.ts.net:8443", "alias": "Work Mac", "lastConnectedAtMs": 500}
            ]
        """.trimIndent()
        val decoded = SavedTargetsCodec.decode(partialJson)
        assertEquals(1, decoded.size)
        assertEquals("https://VALID-A.tail00000.ts.net:8443", decoded[0].origin)
        assertEquals("Work Mac", decoded[0].alias)
        assertEquals(500L, decoded[0].lastConnectedAtMs)
    }

    @Test
    fun upsert_deduplicatesCaseInsensitivelyPreservesAliasAndCapsAtMax() {
        var list = emptyList<SavedTarget>()
        list = SavedTargetsCodec.upsert(
            current = list,
            origin = "https://desktop-a.tail00000.ts.net:8443",
            host = "desktop-a.tail00000.ts.net:8443",
            alias = "Main Desktop",
            connectedAtMs = 1_000L
        )
        list = SavedTargetsCodec.upsert(
            current = list,
            origin = "https://desktop-b.tail00000.ts.net:8443",
            host = "desktop-b.tail00000.ts.net:8443",
            alias = "Second Desktop",
            connectedAtMs = 2_000L
        )
        assertEquals(listOf("Second Desktop", "Main Desktop"), list.map { it.displayName })

        // Reconnect desktop-a with different casing & trailing slash and alias=null -> preserves alias!
        list = SavedTargetsCodec.upsert(
            current = list,
            origin = "https://DESKTOP-A.tail00000.ts.net:8443/",
            host = "desktop-a.tail00000.ts.net:8443",
            alias = null,
            connectedAtMs = 3_000L
        )
        assertEquals(2, list.size)
        assertEquals("Main Desktop", list[0].alias)
        assertEquals(3_000L, list[0].lastConnectedAtMs)
        assertEquals("Second Desktop", list[1].alias)

        // Cap enforcement at MAX_SAVED_TARGETS (20)
        var many = emptyList<SavedTarget>()
        for (i in 1..25) {
            many = SavedTargetsCodec.upsert(
                current = many,
                origin = "https://host-$i.tail00000.ts.net:8443",
                host = "host-$i.tail00000.ts.net:8443",
                connectedAtMs = i.toLong() * 100L
            )
        }
        assertEquals(SavedTargetsCodec.MAX_SAVED_TARGETS, many.size)
        assertEquals("host-25", many.first().displayName)
        assertEquals("host-6", many.last().displayName)
    }

    @Test
    fun renameAndRemove_preserveOrderAndMatchingCaseInsensitively() {
        val initial = listOf(
            SavedTarget("https://alpha.tail00000.ts.net:8443", "alpha.tail00000.ts.net:8443", "Alpha", 300L),
            SavedTarget("https://beta.tail00000.ts.net:8443", "beta.tail00000.ts.net:8443", "", 200L),
            SavedTarget("https://gamma.tail00000.ts.net:8443", "gamma.tail00000.ts.net:8443", "Gamma", 100L)
        )

        val renamed = SavedTargetsCodec.rename(initial, "https://BETA.tail00000.ts.net:8443/", "  Beta Box  ")
        assertEquals(listOf("Alpha", "Beta Box", "Gamma"), renamed.map { it.displayName })
        assertEquals(200L, renamed[1].lastConnectedAtMs)

        // Clearing alias falls back to short host
        val clearedAlias = SavedTargetsCodec.rename(renamed, "https://alpha.tail00000.ts.net:8443", "   ")
        assertEquals("alpha", clearedAlias[0].displayName)
        assertEquals("", clearedAlias[0].alias)

        val removed = SavedTargetsCodec.remove(clearedAlias, "https://beta.tail00000.ts.net:8443")
        assertEquals(2, removed.size)
        assertEquals(listOf("alpha", "Gamma"), removed.map { it.displayName })
    }

    @Test
    fun keyValueTargetStore_migratesLegacySingleTargetAndKeepsLastTargetSynced() {
        val storage = InMemoryKeyValueStorage()
        storage.strings[KeyValueTargetStore.KEY_LAST_TARGET_ORIGIN] = "https://legacy.tail00000.ts.net:8443"
        storage.strings[KeyValueTargetStore.KEY_LAST_TARGET_HOST] = "legacy.tail00000.ts.net:8443"

        val store = KeyValueTargetStore(storage)
        val migrated = store.getSavedTargets()
        assertEquals(1, migrated.size)
        assertEquals("https://legacy.tail00000.ts.net:8443", migrated[0].origin)
        assertEquals("legacy.tail00000.ts.net:8443", migrated[0].host)
        assertTrue(!storage.strings[KeyValueTargetStore.KEY_SAVED_TARGETS_JSON].isNullOrBlank())

        // Upsert second desktop -> moves to head and syncs legacy keys
        store.upsertSavedTarget(
            origin = "https://new-mac.tail00000.ts.net:8444",
            host = "new-mac.tail00000.ts.net:8444",
            alias = "Studio",
            connectedAtMs = 10_000L
        )
        assertEquals(2, store.getSavedTargets().size)
        assertEquals("https://new-mac.tail00000.ts.net:8444", store.getLastTarget()?.origin)
        assertEquals("https://new-mac.tail00000.ts.net:8444", storage.strings[KeyValueTargetStore.KEY_LAST_TARGET_ORIGIN])
        assertEquals("new-mac.tail00000.ts.net:8444", storage.strings[KeyValueTargetStore.KEY_LAST_TARGET_HOST])

        // Remove head -> legacy keys sync back to remaining head
        store.removeSavedTarget("https://new-mac.tail00000.ts.net:8444")
        assertEquals(1, store.getSavedTargets().size)
        assertEquals("https://legacy.tail00000.ts.net:8443", storage.strings[KeyValueTargetStore.KEY_LAST_TARGET_ORIGIN])
        assertEquals("legacy.tail00000.ts.net:8443", storage.strings[KeyValueTargetStore.KEY_LAST_TARGET_HOST])

        // Clear all targets
        store.clearLastTarget()
        assertEquals(emptyList<SavedTarget>(), store.getSavedTargets())
        assertNull(store.getLastTarget())
        assertNull(storage.strings[KeyValueTargetStore.KEY_SAVED_TARGETS_JSON])
        assertNull(storage.strings[KeyValueTargetStore.KEY_LAST_TARGET_ORIGIN])
    }
}
