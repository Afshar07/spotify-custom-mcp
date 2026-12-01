package com.afshar.spotifysessionobserver

import org.junit.Assert.assertEquals
import org.junit.Test

class SessionFilesTest {

    @Test
    fun `session id is a sortable utc stamp plus the random suffix`() {
        assertEquals(
            "20231114T221320Z-001f",
            SessionFiles.newSessionId(1_700_000_000_500L, 0x1F),
        )
    }

    @Test
    fun `session id suffix is four lowercase hex digits and masks sign bits`() {
        assertEquals(
            "20231114T221320Z-ffff",
            SessionFiles.newSessionId(1_700_000_000_500L, -1),
        )
    }
}
