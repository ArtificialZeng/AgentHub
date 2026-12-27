package com.agenthub.app

import android.Manifest
import android.app.Application
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

class App : Application() {
    override fun onCreate() {
        super.onCreate()
        Notifier.channels(this)
        Hub.init(this)
        ProcessLifecycleOwner.get().lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onStart(owner: LifecycleOwner) { Hub.setForeground(true) }
            override fun onStop(owner: LifecycleOwner) { Hub.setForeground(false) }
        })
    }
}

/**
 * Foreground service: keeps the process (and with it the encrypted relay connection) alive while the app is in the
 * background, so replies and permission requests show up as notifications right away. No Google push service involved.
 */
class SyncService : Service() {
    private var job: Job? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        Hub.init(this)
        val n = status("正在连接…")
        if (Build.VERSION.SDK_INT >= 34) startForeground(ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE) else startForeground(ID, n)
        job = Hub.scope.launch {
            Hub.summary.collect { text ->
                if (text.isNotBlank() && (Build.VERSION.SDK_INT < 33 || ContextCompat.checkSelfPermission(this@SyncService, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED)) {
                    NotificationManagerCompat.from(this@SyncService).notify(ID, status(text))
                }
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int = START_STICKY

    override fun onDestroy() { job?.cancel(); super.onDestroy() }

    private fun status(text: String): Notification =
        NotificationCompat.Builder(this, Notifier.CH_STATUS)
            .setSmallIcon(R.drawable.ic_stat)
            .setContentTitle("AgentHub · 与AI对话")
            .setContentText(text)
            .setOngoing(true).setShowWhen(false).setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setContentIntent(Notifier.openIntent(this, null, null))
            .build()

    companion object {
        private const val ID = 1
        fun start(ctx: Context) {
            try { ContextCompat.startForegroundService(ctx, Intent(ctx, SyncService::class.java)) } catch (e: Exception) { /* not allowed from the background right now; the next app start does it */ }
        }
        fun stop(ctx: Context) { ctx.stopService(Intent(ctx, SyncService::class.java)) }
    }
}

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(ctx: Context, intent: Intent) {
        Hub.init(ctx)
        if (Hub.sessions.value.isNotEmpty()) SyncService.start(ctx)
    }
}

object Notifier {
    const val CH_STATUS = "status"
    const val CH_REPLY = "reply"
    const val CH_ATTN = "attention"
    const val EXTRA_OPEN = "open"
    const val EXTRA_HUB = "hub"

    fun channels(ctx: Context) {
        val nm = ctx.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CH_STATUS, "连接状态", NotificationManager.IMPORTANCE_MIN).apply { setShowBadge(false) })
        // Both are "pop up on screen and make a sound" channels; the user can tune each one in system settings.
        nm.createNotificationChannel(NotificationChannel(CH_REPLY, "Agent 回复", NotificationManager.IMPORTANCE_HIGH).apply { enableVibration(true); enableLights(true) })
        nm.createNotificationChannel(NotificationChannel(CH_ATTN, "等待授权 / 需要回应", NotificationManager.IMPORTANCE_HIGH).apply { enableVibration(true); enableLights(true) })
    }

    /** Opens the app, optionally straight into a conversation on one of the paired computers. */
    fun openIntent(ctx: Context, hubId: String?, key: String?): PendingIntent {
        val i = Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        if (hubId != null) i.putExtra(EXTRA_HUB, hubId)
        if (key != null) i.putExtra(EXTRA_OPEN, key)
        return PendingIntent.getActivity(ctx, "${hubId ?: ""}|${key ?: ""}".hashCode(), i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    private fun allowed(ctx: Context) =
        Build.VERSION.SDK_INT < 33 || ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    private fun post(ctx: Context, tag: String, n: Notification) {
        if (!allowed(ctx)) return
        try { NotificationManagerCompat.from(ctx).notify(tag, 2, n) } catch (e: SecurityException) { /* permission revoked meanwhile */ }
    }

    /** An agent finished a reply while the app was not in front. */
    fun reply(ctx: Context, tag: String, hubId: String, key: String, title: String, text: String) {
        post(ctx, tag, NotificationCompat.Builder(ctx, CH_REPLY)
            .setSmallIcon(R.drawable.ic_stat).setColor(0xFF10B981.toInt())
            .setContentTitle(title).setContentText(text.replace('\n', ' '))
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setAutoCancel(true).setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH).setDefaults(NotificationCompat.DEFAULT_ALL)
            .setContentIntent(openIntent(ctx, hubId, key)).build())
    }

    /** An agent on a computer is blocked on the human (permission prompt…). */
    fun attention(ctx: Context, tag: String, hubId: String, key: String?, title: String, text: String) {
        post(ctx, tag, NotificationCompat.Builder(ctx, CH_ATTN)
            .setSmallIcon(R.drawable.ic_stat).setColor(0xFFF59E0B.toInt())
            .setContentTitle("⚠ $title").setContentText(text.replace('\n', ' '))
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setAutoCancel(true).setCategory(NotificationCompat.CATEGORY_ALARM)
            .setPriority(NotificationCompat.PRIORITY_MAX).setDefaults(NotificationCompat.DEFAULT_ALL)
            .setContentIntent(openIntent(ctx, hubId, key)).build())
    }

    fun cancel(ctx: Context, tag: String) { NotificationManagerCompat.from(ctx).cancel(tag, 2) }
}
