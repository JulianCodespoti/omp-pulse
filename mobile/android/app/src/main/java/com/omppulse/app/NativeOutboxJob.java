package com.omppulse.app;

import android.app.job.JobScheduler;
import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.os.PersistableBundle;
import android.os.SystemClock;
import android.util.Log;

/** Persistent network-constrained retry entry point independent of notifications. */
public final class NativeOutboxJob extends JobService {
    private static final String TAG = "OmpNativeOutboxJob";
    private static final int JOB_ID = 0x4f4d50;
    // Scheduling the running ID makes Android cancel the current execution.
    // Persist the successor in the other slot before acknowledging completion.
    private static final int OTHER_JOB_ID = JOB_ID + 1;
    private static final long NO_RETRY = Long.MAX_VALUE;
    private static final Object LOCK = new Object();
    private static final Handler MAIN = new Handler(Looper.getMainLooper());

    private static final String DUE_TIME = "dueTime";
    private static boolean schedulerKnown;
    private static int scheduledId = JOB_ID;
    // Absolute elapsed times: asking again for the remaining 12 s of a 30 s
    // follow-up must not cancel and replace the job already due at that instant.
    private static long scheduledAt = NO_RETRY;
    private static long nextAt = NO_RETRY;
    private static long workGeneration;
    private static boolean running;
    private static Context application;
    private static JobParameters activeJob;
    private static long activeGeneration;
    private long startedGeneration;

    static long beginPass() {
        synchronized (LOCK) { return workGeneration; }
    }

    /** Cold-start recovery before HTTP. A running job or existing retry already covers it. */
    static void guard(Context context, long delayMillis) {
        synchronized (LOCK) {
            if (!running && scheduledAt == NO_RETRY) {
                scheduleLocked(context, SystemClock.elapsedRealtime() + delayMillis);
            }
        }
    }

    /** A committed send or an actual retry. Either one fences an older pass's idle result. */
    public static void schedule(Context context, long delayMillis) {
        long at = SystemClock.elapsedRealtime() + Math.max(0, delayMillis);
        synchronized (LOCK) {
            workGeneration++;
            if (running) nextAt = Math.min(nextAt, at);
            else scheduleLocked(context, at);
        }
    }

    /** A full pass with no follow-up can retire a guard, but never a concurrent save. */
    static void finishPass(Context context, long generation) {
        synchronized (LOCK) {
            if (workGeneration != generation) return;
            nextAt = NO_RETRY;
            if (!schedulerKnown || scheduledAt != NO_RETRY) {
                JobScheduler scheduler = (JobScheduler) context.getSystemService(Context.JOB_SCHEDULER_SERVICE);
                if (scheduler == null) return;
                restorePendingLocked(scheduler);
                if (scheduledAt != NO_RETRY) {
                    scheduler.cancel(scheduledId);
                    scheduledAt = NO_RETRY;
                }
            }
        }
    }

    @Override public boolean onStartJob(JobParameters parameters) {
        final long generation;
        final JobParameters previous;
        synchronized (LOCK) {
            workGeneration++;
            int id = parameters.getJobId();
            previous = running && activeJob.getJobId() != id ? activeJob : null;
            if (previous != null) {
                // Process loss during handoff can leave both IDs runnable. The
                // new owner scans every row, so retire the other execution once.
                schedulerKnown = true;
                scheduledAt = NO_RETRY;
            } else if (scheduledId == id) {
                scheduledAt = NO_RETRY;
            }
            scheduledId = id == JOB_ID ? OTHER_JOB_ID : JOB_ID;
            running = true;
            nextAt = NO_RETRY;
            application = getApplicationContext();
            activeJob = parameters;
            generation = ++activeGeneration;
            startedGeneration = generation;
        }
        if (previous != null) jobFinished(previous, false);
        // Android lifecycle callbacks run on main; delivery completes on its worker.
        // Queue completion on main as well, so a stop either precedes or follows the
        // entire scheduler handoff, never an ownership-cleared persistence gap.
        NativeOutbox.runJob(this,
                () -> MAIN.post(() -> finishDeliveryJob(parameters, generation)));
        return true;
    }

    private void finishDeliveryJob(JobParameters parameters, long generation) {
        synchronized (LOCK) {
            if (activeJob == null || activeGeneration != generation || !running) return;
            long retry = nextAt;
            boolean persisted = retry == NO_RETRY || scheduleLocked(application, retry);
            // A stop or a newer start may have taken ownership during handoff.
            if (activeJob == null || activeGeneration != generation || !running) return;
            if (!persisted) {
                running = false;
                nextAt = NO_RETRY;
                // jobFinished queues a framework message, not a synchronous scheduler
                // acknowledgement. Retain ownership until stop/start so an already
                // queued stop still requests recovery if that message has not run.
                jobFinished(parameters, true);
                return;
            }
            // A pending retry is persisted before ownership can be retired. An empty
            // completed drain needs neither a replacement job nor stop-time recovery.
            jobFinished(parameters, false);
            if (activeJob == null || activeGeneration != generation) return;
            activeJob = null;
            running = false;
            nextAt = NO_RETRY;
        }
    }

    @Override public boolean onStopJob(JobParameters parameters) {
        synchronized (LOCK) {
            // Start/stop parameters are separately parceled objects. Android orders
            // lifecycle calls on main; match its job ID, and reject an old service's
            // callback using our own run generation rather than Java object identity.
            if (activeJob == null || activeJob.getJobId() != parameters.getJobId()
                    || startedGeneration != activeGeneration) return false;
            workGeneration++;
            schedulerKnown = false;
            scheduledId = parameters.getJobId();
            scheduledAt = NO_RETRY;
            activeJob = null;
            running = false;
            nextAt = NO_RETRY;
        }
        // Pending state is unknown (or completion's scheduler handoff failed).
        // Acknowledge recovery in the stop response itself, before process reclamation.
        return true;
    }

    // Only the cross-boot hint uses wall time. A crash between persisting a
    // successor and jobFinished can leave two copies; retain the earlier one.
    private static void restorePendingLocked(JobScheduler scheduler) {
        if (schedulerKnown) return;
        scheduledAt = NO_RETRY;
        for (JobInfo job : scheduler.getAllPendingJobs()) {
            int id = job.getId();
            if (id != JOB_ID && id != OTHER_JOB_ID) continue;
            if (activeJob != null && activeJob.getJobId() == id) continue;
            long remaining = job.getExtras().getLong(DUE_TIME, Long.MAX_VALUE) - System.currentTimeMillis();
            long at = SystemClock.elapsedRealtime() + Math.max(0, Math.min(remaining, job.getMinLatencyMillis()));
            if (scheduledAt != NO_RETRY) {
                scheduler.cancel(at < scheduledAt ? scheduledId : id);
                if (at >= scheduledAt) continue;
            }
            scheduledId = id;
            scheduledAt = at;
        }
        schedulerKnown = true;
    }

    /** Called under LOCK; a successful return acknowledges durable scheduler ownership. */
    private static boolean scheduleLocked(Context app, long at) {
        if (scheduledAt <= at) return true;
        JobScheduler scheduler = (JobScheduler) app.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (scheduler == null) return false;
        restorePendingLocked(scheduler);
        if (scheduledAt <= at) return true;
        int id = scheduledId;
        JobInfo.Builder builder = new JobInfo.Builder(
                id, new ComponentName(app, NativeOutboxJob.class))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPersisted(true);
        long delay = at - SystemClock.elapsedRealtime();
        if (delay > 0) {
            PersistableBundle extras = new PersistableBundle();
            extras.putLong(DUE_TIME, System.currentTimeMillis() + delay);
            builder.setExtras(extras).setMinimumLatency(delay);
        }
        long generation = activeGeneration;
        int result;
        try {
            result = scheduler.schedule(builder.build());
        } catch (IllegalStateException exhausted) {
            // Android can throw instead of returning RESULT_FAILURE at the job limit.
            Log.w(TAG, "JobScheduler cannot accept native sender recovery job");
            return false;
        }
        if (result == JobScheduler.RESULT_SUCCESS) {
            if (activeGeneration == generation) {
                scheduledId = id;
                scheduledAt = at;
            }
            return true;
        }
        Log.w(TAG, "JobScheduler declined native sender recovery job");
        return false;
    }
}
