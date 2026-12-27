package com.agenthub.app

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import com.agenthub.app.ui.AgentHubTheme
import com.agenthub.app.ui.Nav
import com.agenthub.app.ui.Root

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        // not again when the system rebuilds the screen (rotation, dark mode): it still holds the intent the app was opened with
        if (savedInstanceState == null) handle(intent)
        setContent { AgentHubTheme { Root() } }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handle(intent)
    }

    private fun handle(i: Intent?) {
        if (i == null) return
        // from a notification: the conversation, on the computer it belongs to
        val hub = i.getStringExtra(Notifier.EXTRA_HUB)
        i.getStringExtra(Notifier.EXTRA_OPEN)?.let { key -> if (hub != null) { Nav.tab = 0; Nav.openOn(hub, key) } }
        // A pairing link replaces which computer this phone talks to, so it is never applied without asking.
        if (i.action == Intent.ACTION_VIEW) i.dataString?.let { if (Pairing.parse(it) != null) Nav.pendingPair = it }
        i.removeExtra(Notifier.EXTRA_OPEN); i.removeExtra(Notifier.EXTRA_HUB)
    }

    override fun onStart() {
        super.onStart()
        if (Hub.sessions.value.isNotEmpty()) SyncService.start(this)
    }
}
