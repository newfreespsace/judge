import SocketIO, { Socket } from "socket.io-client";
import winston from "winston";
import lodashDebounce from "lodash.debounce";
import SocketIOParser from "socket.io-msgpack-parser";

import config, { updateServerSideConfig } from "./config";
import taskHandler, { Task } from "./task";
import { HackTask, runHack } from "./task/hack";
import { SubmissionProgress, SubmissionProgressType } from "./task/submission";

import getSystemInfo from "./systemInfo";
import { CanceledError } from "./error";

export class RPC {
  // eslint-disable-next-line no-undef
  private socket: Socket;

  private hackClaimVersion: number;

  private extraTestsVersion: number;

  /**
   * For each task:
   * * Functions to stop all the sandboxes and reject sandbox promises with CanceledErrors
   *   if the task is running sandboxes
   * * Otherwise a empty set
   */
  private pendingTaskCancelCallback: Map<string, Set<() => void>> = new Map();

  async connect() {
    winston.info("Trying to connect to the server...");

    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.close();
    }

    let { serverUrl } = config;
    while (serverUrl.endsWith("/")) serverUrl = serverUrl.slice(0, -1);
    this.socket = SocketIO(`${serverUrl}/judge`, {
      path: "/api/socket",
      transports: ["websocket"],
      query: {
        key: config.key,
        extraTests: "1"
      },
      ...{
        maxHttpBufferSize: 1e9,
        parser: SocketIOParser
      }
    });

    this.socket.on("connect", () => {
      winston.info("Successfully connected to the server, awaiting authorization");
    });

    this.socket.on("disconnect", () => {
      this.restart();
    });

    this.socket.on("cancel", (taskId: string) => this.cancelTask(taskId));

    this.socket.on("authenticationFailed", () => {
      winston.error("Failed to authentication to server, please check your key");
      process.exit(1);
    });

    await this.withTimeout(
      new Promise<void>(resolve => {
        this.socket.on(
          "ready",
          async (
            name: string,
            serverSideConfig: unknown,
            capabilities?: { hack?: number; hackClaim?: number; extraTests?: number }
          ) => {
            winston.info(`Successfully authorized as ${name}`);
            updateServerSideConfig(serverSideConfig);
            this.hackClaimVersion = capabilities?.hack === 1 ? 1 : 0;
            if (this.hackClaimVersion && capabilities.hackClaim === 2) this.hackClaimVersion = 2;
            this.extraTestsVersion = capabilities?.extraTests;
            this.socket.emit("systemInfo", await getSystemInfo());

            resolve();
          }
        );
      })
    );
  }

  restart() {
    winston.error("Disconnected from server, restarting");
    this.cancelAllTasks();
    process.exit(100);
  }

  async withTimeout<T>(promise: Promise<T>): Promise<T> {
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        winston.error(`Timed out after ${config.rpcTimeout} milliseconds, assuming disconnected`);
        this.restart();
      }, config.rpcTimeout);

      function onPromiseReady(action: () => void) {
        clearTimeout(timer);
        action();
      }

      promise.then(result => onPromiseReady(() => resolve(result))).catch(error => onPromiseReady(() => reject(error)));
    });
  }

  onCancel(taskId: string, callback: () => void): () => void {
    const callbacks = this.pendingTaskCancelCallback.get(taskId);
    if (!callbacks) {
      // Already canceled
      callback();
      return () => null;
    }
    callbacks.add(callback);
    return () => callbacks.delete(callback);
  }

  private cancelTask(taskId: string) {
    winston.info(`Canceling task ${taskId}`);
    const callbacks = this.pendingTaskCancelCallback.get(taskId);
    if (callbacks) {
      // No such task or already canceled
      this.pendingTaskCancelCallback.delete(taskId);
      callbacks.forEach(f => f());
    }
  }

  private cancelAllTasks() {
    this.pendingTaskCancelCallback.forEach((callbacks, taskId) => {
      winston.info(`Canceling task ${taskId} since connection lost`);
      callbacks.forEach(f => f());
    });
  }

  isCanceled(taskId: string) {
    return !this.pendingTaskCancelCallback.has(taskId);
  }

  ensureNotCanceled(taskId: string) {
    if (this.isCanceled(taskId)) {
      winston.info(`Task ${taskId} canceled`);
      throw new CanceledError();
    }
  }

  async requestFiles(fileUuids: string[]) {
    winston.info(`Requesting for ${fileUuids.length} files from server`);

    const urls = await this.withTimeout(
      new Promise<string[]>(resolve => {
        winston.info(`Request sent for ${fileUuids.length} files`);
        this.socket.emit("requestFiles", fileUuids, (responseUrls: string[]) => {
          winston.info(`Got download URLs for ${fileUuids.length} files`);
          resolve(responseUrls);
        });
      })
    );

    return urls;
  }

  private async request<T>(event: string, payload: unknown): Promise<T> {
    return await this.withTimeout(
      new Promise<T>(resolve => {
        this.socket.emit(event, payload, resolve);
      })
    );
  }

  async startHackConsumer() {
    if (!this.hackClaimVersion) return;

    for (;;) {
      const task = await this.request<HackTask | false>("claimHack", this.hackClaimVersion);
      if (!task) {
        await new Promise(resolve => {
          setTimeout(resolve, 2000);
        });
        continue;
      }

      const { taskId } = task;
      this.pendingTaskCancelCallback.set(taskId, new Set());
      const heartbeat = setInterval(async () => {
        try {
          if (!(await this.request<boolean>("heartbeatHack", taskId))) this.cancelTask(taskId);
        } catch {
          this.cancelTask(taskId);
        }
      }, 15000);

      try {
        const report = await runHack(task);
        this.ensureNotCanceled(taskId);
        await this.request<boolean>("finishHack", { taskId, report });
      } catch (error) {
        if (!(error instanceof CanceledError)) winston.error(`Unable to process Hack task ${taskId}`);
      } finally {
        clearInterval(heartbeat);
        this.pendingTaskCancelCallback.delete(taskId);
      }
    }
  }

  async startTaskConsumerThread(threadId: number) {
    for (;;) {
      this.socket.emit("consumeTask", threadId);
      winston.info(`[Thread ${threadId}] Consuming task`);

      const taskAndAck = await new Promise<{ task: Task<unknown, unknown>; ack: () => void }>(resolve => {
        const onTask = (threadIdOfTask: number, task: Task<unknown, unknown>, ack: () => void) => {
          if (threadIdOfTask !== threadId) return;
          this.socket.off("task", onTask);
          resolve({ task, ack });
        };

        this.socket.on("task", onTask);
      });

      const { task, ack } = taskAndAck;
      task.getExtraTest = id => this.request("getExtraTest", { id, taskId: task.taskId });
      const taskInfo = `{ taskId: ${task.taskId}, type: ${task.type} }`;
      winston.info(`[Thread ${threadId}] Got task: ${taskInfo}`);

      let canceled = false;
      this.pendingTaskCancelCallback.set(
        task.taskId,
        new Set([
          () => {
            canceled = true;
          }
        ])
      );

      // Debounce the onProgress function so we won't send progress too fast to the server
      const reportProgress = lodashDebounce(async (progress: unknown) => {
        winston.verbose(`[Thread ${threadId}] Reporting progress for task ${taskInfo}`);
        this.socket.emit("progress", {
          taskMeta: {
            taskId: task.taskId,
            type: task.type
          },
          progress
        });
      }, 100);
      task.reportProgressRaw = (progress: unknown) => {
        if (canceled) throw new CanceledError();
        reportProgress(progress);
      };

      try {
        await taskHandler(task);
      } catch (e) {
        if (!(e instanceof CanceledError)) {
          winston.error(`Unexpected error caught from taskHandler: ${e}`);
        }
      }

      this.pendingTaskCancelCallback.delete(task.taskId);

      ack();
      winston.info(`[Thread ${threadId}] Sent ack for finished task ${taskInfo}`);
    }
  }

  async startExtraTestsConsumer() {
    if (this.extraTestsVersion !== 1) return;
    for (;;) {
      const task = await this.request<Task<unknown, SubmissionProgress<unknown>> | false>("claimExtraTests", 1);
      if (!task) {
        await new Promise(resolve => {
          setTimeout(resolve, 2000);
        });
        continue;
      }
      const { taskId, type } = task;
      this.pendingTaskCancelCallback.set(taskId, new Set());
      const heartbeat = setInterval(async () => {
        try {
          if (!(await this.request<boolean>("heartbeatExtraTests", taskId))) this.cancelTask(taskId);
        } catch {
          this.cancelTask(taskId);
        }
      }, 15000);

      let finished: SubmissionProgress<unknown>;
      task.getExtraTest = id => this.request("getExtraTest", { id, taskId });
      task.reportProgressRaw = progress => {
        this.ensureNotCanceled(taskId);
        if (progress.progressType === SubmissionProgressType.Finished) finished = progress;
      };
      try {
        await taskHandler(task);
        this.ensureNotCanceled(taskId);
        if (finished)
          await this.request<boolean>("finishExtraTests", { taskMeta: { taskId, type }, progress: finished });
      } catch (error) {
        if (!(error instanceof CanceledError)) winston.error(`Unable to process Extra Tests task ${taskId}`);
      } finally {
        clearInterval(heartbeat);
        this.pendingTaskCancelCallback.delete(taskId);
      }
    }
  }
}

export default new RPC();
