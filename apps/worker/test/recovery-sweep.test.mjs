import test from "node:test";
import assert from "node:assert/strict";
import { sweepTasks } from "../src/sweep.js";

const RUNNING = "RUNNING";

class FakeStatement {
  constructor(db, sql) {
    this.db = db;
    this.sql = sql;
    this.values = [];
  }

  bind(...values) {
    this.values = values;
    return this;
  }

  async all() {
    if (this.sql.includes("lease_until IS NOT NULL")) {
      const [status, now, cooldownCutoff, limit] = this.values;
      return {
        results: this.db.tasks
          .filter((task) =>
            task.status === status &&
            task.lease_until !== null &&
            task.lease_until < now &&
            task.updated_at < cooldownCutoff
          )
          .sort((a, b) => a.lease_until - b.lease_until)
          .slice(0, limit)
          .map((task) => ({ id: task.id })),
      };
    }
    return { results: [] };
  }

  async run() {
    if (this.sql.includes("lease_until IS NOT NULL")) {
      const [updatedAt, id, status, now, cooldownCutoff] = this.values;
      const task = this.db.tasks.find((item) => item.id === id);
      const eligible = task &&
        task.status === status &&
        task.lease_until !== null &&
        task.lease_until < now &&
        task.updated_at < cooldownCutoff;
      if (!eligible) return { meta: { changes: 0 } };
      task.updated_at = updatedAt;
      return { meta: { changes: 1 } };
    }
    return { meta: { changes: 0 } };
  }
}

class FakeD1 {
  constructor(tasks, beforeLeaseGuard) {
    this.tasks = tasks;
    this.beforeLeaseGuard = beforeLeaseGuard;
    this.guardCalls = 0;
  }

  prepare(sql) {
    const statement = new FakeStatement(this, sql);
    if (sql.includes("lease_until IS NOT NULL") && sql.startsWith("UPDATE")) {
      const originalRun = statement.run.bind(statement);
      statement.run = async () => {
        this.guardCalls += 1;
        if (this.beforeLeaseGuard) this.beforeLeaseGuard(this.tasks);
        return originalRun();
      };
    }
    return statement;
  }
}

function expiredTask(id) {
  const now = Math.floor(Date.now() / 1000);
  return {
    id,
    status: RUNNING,
    lease_until: now - 10,
    updated_at: now - 310,
  };
}

test("sweep redispatches an expired RUNNING lease and throttles repeat attempts", async () => {
  const task = expiredTask("expired-task-1");
  const db = new FakeD1([task]);
  const sent = [];
  const result = await sweepTasks({
    aniket_ai_os_db: db,
    aniket_ai_os_tasks: { async send(message) { sent.push(message); } },
  });

  assert.equal(result.expired, 1);
  assert.deepEqual(sent, [{ taskId: task.id }]);
  assert.ok(task.updated_at >= Math.floor(Date.now() / 1000));
  assert.equal(db.guardCalls, 1);

  // A second sweep inside the cooldown window must not enqueue a duplicate.
  const second = await sweepTasks({
    aniket_ai_os_db: db,
    aniket_ai_os_tasks: { async send(message) { sent.push(message); } },
  });
  assert.equal(second.expired, 0);
  assert.equal(sent.length, 1);
});

test("sweep skips a lease renewed after candidate selection", async () => {
  const task = expiredTask("renewed-task-1");
  const db = new FakeD1([task], (tasks) => {
    tasks[0].lease_until = Math.floor(Date.now() / 1000) + 300;
    tasks[0].updated_at = Math.floor(Date.now() / 1000);
  });
  const sent = [];
  const result = await sweepTasks({
    aniket_ai_os_db: db,
    aniket_ai_os_tasks: { async send(message) { sent.push(message); } },
  });

  assert.equal(result.expired, 0);
  assert.deepEqual(sent, []);
  assert.equal(db.guardCalls, 1);
  assert.ok(task.lease_until > Math.floor(Date.now() / 1000));
});

test("sweep returns zero recovery counts when bindings are missing", async () => {
  const result = await sweepTasks({});
  assert.deepEqual(result, { outbox: 0, stuck: 0, expired: 0 });
});


test("expired lease recovery is capped at five tasks per sweep", async () => {
  const tasks = Array.from({ length: 7 }, (_, index) => expiredTask("expired-batch-" + index));
  const db = new FakeD1(tasks);
  const sent = [];
  const result = await sweepTasks({
    aniket_ai_os_db: db,
    aniket_ai_os_tasks: { async send(message) { sent.push(message); } },
  });

  assert.equal(result.expired, 5);
  assert.equal(sent.length, 5);
});
