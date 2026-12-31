package com.omppulse.app;

import java.util.ArrayList;
import java.util.List;

/** Android boundaries shared by the JobService lifecycle and SQLite sender fixtures. */
class JobPlatform {
    static final JobScheduler SCHEDULER = new JobScheduler();

    static final class SystemClock {
        static long now;
        static long elapsedRealtime() { return now; }
    }
    static final class Looper {
        static final Looper MAIN = new Looper();
        static Looper getMainLooper() { return MAIN; }
    }
    static final class Handler {
        final List<Runnable> queued = new ArrayList<>();
        Handler(Looper looper) {}
        boolean post(Runnable task) { queued.add(task); return true; }
        void runNext() { queued.remove(0).run(); }
    }
    static class Context {
        static final String JOB_SCHEDULER_SERVICE = "jobscheduler";
        Context getApplicationContext() { return this; }
        Object getSystemService(String name) { return SCHEDULER; }
    }
    static final class JobParameters {
        private final int id;
        JobParameters() { this(0x4f4d50); }
        JobParameters(int id) { this.id = id; }
        int getJobId() { return id; }
    }
    static final class ComponentName {
        ComponentName(Context context, Class<?> service) {}
    }
    static final class PersistableBundle {
        private final java.util.Map<String, Long> values = new java.util.HashMap<>();
        void putLong(String name, long value) { values.put(name, value); }
        long getLong(String name, long fallback) { return values.getOrDefault(name, fallback); }
    }
    static final class JobInfo {
        static final int NETWORK_TYPE_ANY = 1;
        long delay;
        int id, network;
        boolean persisted;
        PersistableBundle extras = new PersistableBundle();
        int getId() { return id; }
        long getMinLatencyMillis() { return delay; }
        PersistableBundle getExtras() { return extras; }
        static final class Builder {
            private final JobInfo info = new JobInfo();
            Builder(int id, ComponentName service) { info.id = id; }
            Builder setRequiredNetworkType(int network) { info.network = network; return this; }
            Builder setPersisted(boolean value) { info.persisted = value; return this; }
            Builder setExtras(PersistableBundle extras) { info.extras = extras; return this; }
            Builder setMinimumLatency(long delay) { info.delay = delay; return this; }
            JobInfo build() { return info; }
        }
    }
    static final class JobScheduler {
        static final int RESULT_SUCCESS = 1;
        boolean accept = true;
        boolean durable;
        int attempts, schedules, cancellations;
        long delay;
        Runnable scheduleHook;
        JobInfo pending;
        JobInfo previous;
        JobParameters start() {
            if (!durable) throw new AssertionError("no persisted job to start");
            durable = false;
            return new JobParameters(pending.id);
        }
        List<JobInfo> getAllPendingJobs() {
            if (previous != null) return durable ? List.of(previous, pending) : List.of(previous);
            return durable ? List.of(pending) : List.of();
        }
        void reset() {
            accept = true;
            durable = false;
            attempts = schedules = cancellations = 0;
            delay = 0;
            pending = previous = null;
            scheduleHook = null;
        }
        void cancel(int id) {
            if (previous != null && previous.id == id) {
                cancellations++;
                previous = null;
                return;
            }
            if (!durable || id != pending.id) throw new AssertionError("no such pending job");
            cancellations++;
            durable = false;
        }
        int schedule(JobInfo info) {
            attempts++;
            if (!info.persisted || info.network != JobInfo.NETWORK_TYPE_ANY)
                throw new AssertionError("recovery must be persisted and network constrained");
            Runnable hook = scheduleHook;
            scheduleHook = null;
            if (hook != null) hook.run();
            if (!accept) return 0;
            schedules++;
            durable = true;
            pending = info;
            delay = info.delay;
            return RESULT_SUCCESS;
        }
    }
}
