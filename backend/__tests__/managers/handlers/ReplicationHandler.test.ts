// Mocks
const mockRunResticCommand = jest.fn();
const mockGenerateResticRepoPath = jest.fn();
const mockTrackProcess = jest.fn();
const mockKillProcess = jest.fn();
const mockInitializeReplications = jest.fn();
const mockUpdateReplicationAction = jest.fn();
const mockUpdateReplicationResticProgress = jest.fn();
const mockPruneHandler = { prune: jest.fn().mockResolvedValue({ success: true }) };

jest.mock('../../../src/utils/restic/restic', () => ({
	runResticCommand: (...args: any[]) => mockRunResticCommand(...args),
}));

jest.mock('../../../src/utils/restic/helpers', () => ({
	generateResticRepoPath: (...args: any[]) => mockGenerateResticRepoPath(...args),
}));

jest.mock('../../../src/managers/ProcessManager', () => ({
	processManager: {
		trackProcess: (...args: any[]) => mockTrackProcess(...args),
		killProcess: (...args: any[]) => mockKillProcess(...args),
	},
}));

jest.mock('../../../src/managers/handlers/PruneHandler', () => ({
	PruneHandler: jest.fn().mockImplementation(() => mockPruneHandler),
}));

jest.mock('../../../src/services/ConfigService', () => ({
	configService: { config: { ENCRYPTION_KEY: 'test-encryption-key' } },
}));

import { EventEmitter } from 'events';
import { ReplicationHandler } from '../../../src/managers/handlers/ReplicationHandler';
import { ResolvedReplicationStorage } from '../../../src/types/events';

describe('ReplicationHandler', () => {
	let emitter: EventEmitter;
	let mockProgressManager: any;
	let cancelledBackups: Set<string>;
	let handler: ReplicationHandler;

	const planId = 'plan-1';
	const backupId = 'backup-1';
	const sourceRepoPath = '/repo/source';
	const pruneSettings = { snapCount: 5, policy: 'keep-last' };
	const retryInfo = { attempts: 0, maxAttempts: 1 };

	const resolvedStorages: ResolvedReplicationStorage[] = [
		{
			replicationId: 'rep-1',
			storageId: 'storage-1',
			storagePath: '/mirror/path1',
			storageName: 'mirror-storage-1',
			storageType: 'b2',
		},
		{
			replicationId: 'rep-2',
			storageId: 'storage-2',
			storagePath: '/mirror/path2',
			storageName: 'mirror-storage-2',
			storageType: 's3',
		},
	];

	beforeEach(() => {
		jest.clearAllMocks();
		emitter = new EventEmitter();
		mockProgressManager = {
			initializeReplications: mockInitializeReplications.mockResolvedValue(undefined),
			updateReplicationAction: mockUpdateReplicationAction.mockResolvedValue(undefined),
			updateReplicationResticProgress:
				mockUpdateReplicationResticProgress.mockResolvedValue(undefined),
		};
		cancelledBackups = new Set();
		handler = new ReplicationHandler(emitter, mockProgressManager, cancelledBackups);

		mockGenerateResticRepoPath.mockImplementation(
			(name: string, path: string) => `rclone:${name}:${path}`
		);
		mockRunResticCommand.mockResolvedValue('ok');
	});

	describe('replicateSnapshot', () => {
		it('should initialize replication progress entries', async () => {
			await handler.replicateSnapshot(
				planId,
				backupId,
				sourceRepoPath,
				{ encryption: true, compression: true },
				resolvedStorages,
				pruneSettings,
				false,
				retryInfo
			);

			expect(mockInitializeReplications).toHaveBeenCalledWith(planId, backupId, [
				{
					replicationId: 'rep-1',
					storageId: 'storage-1',
					storageName: 'mirror-storage-1',
					storageType: 'b2',
				},
				{
					replicationId: 'rep-2',
					storageId: 'storage-2',
					storageName: 'mirror-storage-2',
					storageType: 's3',
				},
			]);
		});

		it('should replicate sequentially when concurrent is false', async () => {
			const callOrder: string[] = [];
			mockRunResticCommand.mockImplementation(async (args: string[]) => {
				if (args.includes('copy')) {
					const repo = args[1]; // -r <destRepoPath>
					callOrder.push(repo);
				}
				return 'ok';
			});

			const results = await handler.replicateSnapshot(
				planId,
				backupId,
				sourceRepoPath,
				{ encryption: true, compression: true },
				resolvedStorages,
				pruneSettings,
				false,
				retryInfo
			);

			expect(results).toHaveLength(2);
			expect(results[0].replicationId).toBe('rep-1');
			expect(results[1].replicationId).toBe('rep-2');
			// Sequential: second repo path should appear after first
			expect(callOrder.indexOf(callOrder[0])).toBeLessThan(
				callOrder.indexOf(callOrder[callOrder.length - 1])
			);
		});

		it('should replicate concurrently when concurrent is true', async () => {
			const results = await handler.replicateSnapshot(
				planId,
				backupId,
				sourceRepoPath,
				{ encryption: true, compression: true },
				resolvedStorages,
				pruneSettings,
				true,
				retryInfo
			);

			expect(results).toHaveLength(2);
			expect(results[0].status).toBe('completed');
			expect(results[1].status).toBe('completed');
		});

		it('should return completed mirrors on success', async () => {
			const results = await handler.replicateSnapshot(
				planId,
				backupId,
				sourceRepoPath,
				{ encryption: true, compression: true },
				[resolvedStorages[0]],
				pruneSettings,
				false,
				retryInfo
			);

			expect(results).toHaveLength(1);
			expect(results[0]).toMatchObject({
				replicationId: 'rep-1',
				storageId: 'storage-1',
				storageName: 'mirror-storage-1',
				storagePath: '/mirror/path1',
				storageType: 'b2',
				status: 'completed',
			});
			expect(results[0].started).toBeDefined();
			expect(results[0].ended).toBeDefined();
		});

		it('should return failed mirror when restic copy fails', async () => {
			mockRunResticCommand.mockImplementation(async (args: string[]) => {
				if (args.includes('copy')) {
					throw new Error('Copy failed: network error');
				}
				return 'ok';
			});

			const results = await handler.replicateSnapshot(
				planId,
				backupId,
				sourceRepoPath,
				{ encryption: true, compression: true },
				[resolvedStorages[0]],
				pruneSettings,
				false,
				retryInfo
			);

			expect(results).toHaveLength(1);
			expect(results[0].status).toBe('failed');
			expect(results[0].error).toBe('Copy failed: network error');
		});

		it('should emit replication_start event for each storage', async () => {
			const emittedEvents: any[] = [];
			emitter.on('replication_start', data => emittedEvents.push(data));

			await handler.replicateSnapshot(
				planId,
				backupId,
				sourceRepoPath,
				{ encryption: true, compression: true },
				resolvedStorages,
				pruneSettings,
				false,
				retryInfo
			);

			expect(emittedEvents).toHaveLength(2);
			expect(emittedEvents[0]).toMatchObject({
				planId,
				backupId,
				replicationId: 'rep-1',
				storageId: 'storage-1',
			});
			expect(emittedEvents[1]).toMatchObject({
				planId,
				backupId,
				replicationId: 'rep-2',
			});
		});

		it('should emit replication_complete events with success on completion', async () => {
			const emittedEvents: any[] = [];
			emitter.on('replication_complete', data => emittedEvents.push(data));

			await handler.replicateSnapshot(
				planId,
				backupId,
				sourceRepoPath,
				{ encryption: true, compression: true },
				[resolvedStorages[0]],
				pruneSettings,
				false,
				retryInfo
			);

			expect(emittedEvents).toHaveLength(1);
			expect(emittedEvents[0]).toMatchObject({
				planId,
				backupId,
				replicationId: 'rep-1',
				success: true,
			});
		});

		it('should emit replication_complete events with failure on error', async () => {
			mockRunResticCommand.mockImplementation(async (args: string[]) => {
				if (args.includes('copy')) {
					throw new Error('Network timeout');
				}
				return 'ok';
			});

			const emittedEvents: any[] = [];
			emitter.on('replication_complete', data => emittedEvents.push(data));

			await handler.replicateSnapshot(
				planId,
				backupId,
				sourceRepoPath,
				{ encryption: true, compression: true },
				[resolvedStorages[0]],
				pruneSettings,
				false,
				retryInfo
			);

			expect(emittedEvents).toHaveLength(1);
			expect(emittedEvents[0]).toMatchObject({
				planId,
				backupId,
				replicationId: 'rep-1',
				success: false,
				error: 'Network timeout',
			});
		});

		it('should mark remaining mirrors as failed when cancelled during sequential replication', async () => {
			let callCount = 0;
			mockRunResticCommand.mockImplementation(async (args: string[]) => {
				callCount++;
				if (callCount === 3) {
					// Cancel during the first storage's copy command
					cancelledBackups.add(planId + backupId);
				}
				return 'ok';
			});

			const results = await handler.replicateSnapshot(
				planId,
				backupId,
				sourceRepoPath,
				{ encryption: true, compression: true },
				resolvedStorages,
				pruneSettings,
				false,
				retryInfo
			);

			// First one completed, second should be cancelled
			const failedResults = results.filter(r => r.status === 'failed');
			const cancelledResult = failedResults.find(r => r.error === 'Cancelled by user');
			expect(cancelledResult).toBeDefined();
		});

		it('does not start the copy when cancelled during unlock', async () => {
			mockRunResticCommand.mockImplementation(async (args: string[]) => {
				if (args[0] === 'unlock') cancelledBackups.add(planId + backupId);
				return 'ok';
			});

			const results = await handler.replicateSnapshot(
				planId,
				backupId,
				sourceRepoPath,
				{ encryption: true, compression: true },
				[resolvedStorages[0]],
				pruneSettings,
				false,
				retryInfo
			);

			expect(results[0].error).toBe('Cancelled by user');
			const copyCalls = mockRunResticCommand.mock.calls.filter((c: any) => c[0].includes('copy'));
			expect(copyCalls).toHaveLength(0);
		});

		it('stops a copy whose pack count does not change for an hour', async () => {
			jest.useFakeTimers();
			try {
				let rejectCopy: (e: Error) => void = () => {};
				mockKillProcess.mockImplementation(() =>
					rejectCopy(new Error('Process terminated by user'))
				);
				mockRunResticCommand.mockImplementation(
					(args: string[], env: any, onProgress?: (d: Buffer) => void) => {
						if (!args.includes('copy')) return Promise.resolve('ok');
						expect(env.RESTIC_PROGRESS_FPS).toBeDefined();
						return new Promise((_, reject) => {
							rejectCopy = reject;
							onProgress?.(Buffer.from('[0:00] 10.00%  1 / 10 packs copied'));
							setInterval(
								() => onProgress?.(Buffer.from('[1:00] 10.00%  1 / 10 packs copied')),
								60_000
							);
						});
					}
				);

				const resultPromise = handler.replicateSnapshot(
					planId,
					backupId,
					sourceRepoPath,
					{ encryption: true, compression: true },
					[resolvedStorages[0]],
					pruneSettings,
					false,
					retryInfo
				);
				await jest.advanceTimersByTimeAsync(61 * 60 * 1000);
				const results = await resultPromise;

				expect(results[0].status).toBe('failed');
				expect(results[0].error).toMatch(/stalled/);
			} finally {
				mockKillProcess.mockReset();
				jest.clearAllTimers();
				jest.useRealTimers();
			}
		});

		it('should update replication progress actions throughout lifecycle', async () => {
			await handler.replicateSnapshot(
				planId,
				backupId,
				sourceRepoPath,
				{ encryption: true, compression: true },
				[resolvedStorages[0]],
				pruneSettings,
				false,
				retryInfo
			);

			// Check that relevant progress actions were called
			const actionCalls = mockUpdateReplicationAction.mock.calls.map((c: any) => c[3]);
			expect(actionCalls).toContain('REPLICATION_START');
			expect(actionCalls).toContain('REPLICATION_UNLOCK_START');
			expect(actionCalls).toContain('REPLICATION_COPY_START');
			expect(actionCalls).toContain('REPLICATION_COPY_COMPLETE');
			expect(actionCalls).toContain('REPLICATION_COMPLETE');
		});

		it('should track processes with processManager', async () => {
			await handler.replicateSnapshot(
				planId,
				backupId,
				sourceRepoPath,
				{ encryption: true, compression: true },
				[resolvedStorages[0]],
				pruneSettings,
				false,
				retryInfo
			);

			// runResticCommand is called with an onProcess callback that calls trackProcess
			expect(mockRunResticCommand).toHaveBeenCalled();
			// Verify onProcess callback was provided by checking the last argument
			const calls = mockRunResticCommand.mock.calls;
			for (const call of calls) {
				const lastArg = call[call.length - 1];
				if (typeof lastArg === 'function') {
					// Simulate tracking
					lastArg({ pid: 123 });
					expect(mockTrackProcess).toHaveBeenCalledWith(expect.stringContaining('replication-'), {
						pid: 123,
					});
				}
			}
		});

		it('should run prune after successful copy', async () => {
			await handler.replicateSnapshot(
				planId,
				backupId,
				sourceRepoPath,
				{ encryption: true, compression: true },
				[resolvedStorages[0]],
				pruneSettings,
				false,
				retryInfo
			);

			const actionCalls = mockUpdateReplicationAction.mock.calls.map((c: any) => c[3]);
			expect(actionCalls).toContain('REPLICATION_PRUNE_START');
			expect(actionCalls).toContain('REPLICATION_PRUNE_COMPLETE');
		});

		it('should handle prune failure gracefully (non-fatal)', async () => {
			mockPruneHandler.prune.mockRejectedValueOnce(new Error('Prune failed'));

			const results = await handler.replicateSnapshot(
				planId,
				backupId,
				sourceRepoPath,
				{ encryption: true, compression: true },
				[resolvedStorages[0]],
				pruneSettings,
				false,
				retryInfo
			);

			// Mirror should still be completed even if prune fails
			expect(results[0].status).toBe('completed');
			const actionCalls = mockUpdateReplicationAction.mock.calls.map((c: any) => c[3]);
			expect(actionCalls).toContain('REPLICATION_PRUNE_FAILED');
		});

		it('should use --insecure-no-password flags when encryption is false', async () => {
			await handler.replicateSnapshot(
				planId,
				backupId,
				sourceRepoPath,
				{ encryption: false, compression: true }, // no encryption
				[resolvedStorages[0]],
				pruneSettings,
				false,
				retryInfo
			);

			const copyCalls = mockRunResticCommand.mock.calls.filter((c: any) => c[0].includes('copy'));
			expect(copyCalls.length).toBeGreaterThan(0);
			expect(copyCalls[0][0]).toContain('--insecure-no-password');
			expect(copyCalls[0][0]).toContain('--from-insecure-no-password');
		});

		it.each([
			[true, 'auto'],
			[false, 'off'],
		])('should pass the plan compression (%s) to restic copy', async (compression, mode) => {
			await handler.replicateSnapshot(
				planId,
				backupId,
				sourceRepoPath,
				{ encryption: true, compression },
				[resolvedStorages[0]],
				pruneSettings,
				false,
				retryInfo
			);

			const copyArgs = mockRunResticCommand.mock.calls.find((c: any) => c[0].includes('copy'))![0];
			expect(copyArgs[copyArgs.indexOf('--compression') + 1]).toBe(mode);
		});

		it('should report REPLICATION_INIT_FAILED when repo init fails', async () => {
			// First call is repo config check (code 10 = repo doesn't exist)
			// Second call is init (also fails)
			const repoMissingError = Object.assign(new Error('repo not found'), { code: 10 });
			mockRunResticCommand
				.mockRejectedValueOnce(repoMissingError)
				.mockRejectedValueOnce(new Error('Init permission denied'));

			const results = await handler.replicateSnapshot(
				planId,
				backupId,
				sourceRepoPath,
				{ encryption: true, compression: true },
				[resolvedStorages[0]],
				pruneSettings,
				false,
				retryInfo
			);

			expect(results[0].status).toBe('failed');
			expect(results[0].error).toBe('Init permission denied');
			const actionCalls = mockUpdateReplicationAction.mock.calls.map((c: any) => c[3]);
			expect(actionCalls).toContain('REPLICATION_INIT_FAILED');
		});

		const MIRROR_REPO_MISSING_MESSAGE =
			'The mirror repository is missing. It had backups before, so Pluton did not create it again. To start a new repository, remove this mirror from the plan and add it again.';

		it('does not init a missing mirror repo that had snapshots and emits errorCode 10', async () => {
			mockRunResticCommand.mockRejectedValueOnce(
				Object.assign(new Error('repo not found'), { code: 10 })
			);
			const completes: any[] = [];
			emitter.on('replication_complete', e => completes.push(e));

			const results = await handler.replicateSnapshot(
				planId,
				backupId,
				sourceRepoPath,
				{ encryption: true, compression: true },
				[{ ...resolvedStorages[0], hadSnapshots: true }],
				pruneSettings,
				false,
				retryInfo
			);

			expect(results[0].status).toBe('failed');
			expect(results[0].error).toBe(MIRROR_REPO_MISSING_MESSAGE);
			expect(mockRunResticCommand).toHaveBeenCalledTimes(1);
			expect(mockRunResticCommand.mock.calls.some((c: any) => c[0].includes('init'))).toBe(false);
			expect(completes[0]).toMatchObject({ success: false, errorCode: 10 });
		});

		it('checks the mirror repo again after a copy finds it missing', async () => {
			const storages = [{ ...resolvedStorages[0], hadSnapshots: true }];
			const run = () =>
				handler.replicateSnapshot(
					planId,
					backupId,
					sourceRepoPath,
					{ encryption: true, compression: true },
					storages,
					pruneSettings,
					false,
					retryInfo
				);
			const repoMissing = () => Object.assign(new Error('repo not found'), { code: 10 });
			const calledCat = () =>
				mockRunResticCommand.mock.calls.some((c: any) => c[0].includes('cat'));

			mockRunResticCommand.mockResolvedValue('');
			await run();
			expect(calledCat()).toBe(true);

			mockRunResticCommand.mockReset();
			mockRunResticCommand.mockImplementation((args: string[]) =>
				args.includes('copy') ? Promise.reject(repoMissing()) : Promise.resolve('')
			);
			await run();
			expect(calledCat()).toBe(false);

			mockRunResticCommand.mockReset();
			mockRunResticCommand.mockRejectedValue(repoMissing());
			const results = await run();
			expect(calledCat()).toBe(true);
			expect(results[0].error).toBe(MIRROR_REPO_MISSING_MESSAGE);
		});

		it('inits a missing mirror repo that never had snapshots', async () => {
			mockRunResticCommand
				.mockRejectedValueOnce(Object.assign(new Error('repo not found'), { code: 10 }))
				.mockResolvedValue('');

			const results = await handler.replicateSnapshot(
				planId,
				backupId,
				sourceRepoPath,
				{ encryption: true, compression: true },
				[{ ...resolvedStorages[0], hadSnapshots: false }],
				pruneSettings,
				false,
				retryInfo
			);

			expect(results[0].status).toBe('completed');
			expect(mockRunResticCommand.mock.calls[1][0]).toContain('init');
		});
	});

	describe('cancelReplications', () => {
		it('should kill all active replication processes for a backup', async () => {
			// Start a replication that we can check tracking for
			let copyStartedResolve: Function;
			const copyStartedPromise = new Promise(resolve => {
				copyStartedResolve = resolve;
			});
			let copyResolve: Function;
			const copyPromise = new Promise(resolve => {
				copyResolve = resolve;
			});
			mockRunResticCommand.mockImplementation(async (args: string[]) => {
				if (args.includes('copy')) {
					copyStartedResolve!('started');
					// Simulate a long-running copy
					await copyPromise;
				}
				return 'ok';
			});

			// Start replication in the background
			const replicatePromise = handler.replicateSnapshot(
				planId,
				backupId,
				sourceRepoPath,
				{ encryption: true, compression: true },
				[resolvedStorages[0]],
				pruneSettings,
				false,
				retryInfo
			);

			// Wait until copy starts so the replication is definitely active
			await copyStartedPromise;

			// Cancel
			await handler.cancelReplications(backupId);

			// Let the copy complete
			copyResolve!('ok');
			await replicatePromise;

			expect(mockKillProcess).toHaveBeenCalledWith(`replication-${backupId}-rep-1`);
		});

		it('should not throw if no active replications exist', async () => {
			await expect(handler.cancelReplications('non-existent')).resolves.not.toThrow();
		});
	});
});
