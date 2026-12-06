process.env.APP_TITLE = 'Pluton Test';
process.env.SECRET = 'a-super-secret-key-for-testing-123';
process.env.ENCRYPTION_KEY = 'an-encryption-key-for-testing-456';
process.env.APIKEY = 'an-api-key-for-testing-and-so-on-789';
process.env.USER_NAME = 'testUser';
process.env.USER_PASSWORD = 'testPassword';

import { BackupEventService } from '../../src/services/events/BackupEventService';
import { PlanStore } from '../../src/stores/PlanStore';
import { BackupStore } from '../../src/stores/BackupStore';
import { BaseBackupManager } from '../../src/managers/BaseBackupManager';
import { BackupNotification } from '../../src/notifications/BackupNotification';
import { PlanFull } from '../../src/types/plans';
import * as fs from 'fs';
import * as fsPromises from 'fs/promises';
import { BackupInitEvent, BackupStartEvent } from '#core-backend/types/events';

jest.mock('../../src/db/index', () => ({
	db: {
		select: jest.fn(),
		insert: jest.fn(),
		update: jest.fn(),
		delete: jest.fn(),
	},
}));

// Mock all dependencies
jest.mock('../../src/stores/PlanStore');
jest.mock('../../src/stores/BackupStore');
jest.mock('../../src/managers/BaseBackupManager');
jest.mock('../../src/notifications/BackupNotification');
jest.mock('fs');
jest.mock('fs/promises');

// Mock the logger to prevent file I/O during tests and allow spying on log calls
jest.mock('../../src/utils/logger', () => ({
	planLogger: jest.fn().mockReturnValue({
		info: jest.fn(),
		error: jest.fn(),
		warn: jest.fn(),
	}),
}));

describe('BackupEventService', () => {
	let backupEventService: BackupEventService;
	let mockPlanStore: jest.Mocked<PlanStore>;
	let mockBackupStore: jest.Mocked<BackupStore>;
	let mockLocalAgent: jest.Mocked<BaseBackupManager>;
	let mockBackupNotification: jest.Mocked<BackupNotification>;

	beforeEach(() => {
		// Reset mocks to ensure test isolation
		jest.clearAllMocks();

		// Instantiate mocked dependencies
		mockPlanStore = new PlanStore(null as any) as jest.Mocked<PlanStore>;
		mockBackupStore = new BackupStore(null as any) as jest.Mocked<BackupStore>;
		mockLocalAgent = new BaseBackupManager() as jest.Mocked<BaseBackupManager>;

		// Since BackupNotification is instantiated inside the service, we mock its implementation.
		mockBackupNotification = {
			send: jest.fn().mockResolvedValue(undefined),
		} as any;
		(BackupNotification as jest.Mock).mockImplementation(() => mockBackupNotification);

		// Instantiate the service under test with mocked dependencies
		backupEventService = new BackupEventService(mockPlanStore, mockBackupStore, mockLocalAgent);
	});

	describe('onBackupInit', () => {
		const planId = 'plan-123';
		const backupId = 'backup-abc';
		const mockPlan: PlanFull = {
			id: planId,
			title: 'Test Plan',
			sourceId: 'main', // Local device
			storageId: 'storage-xyz',
			sourceType: 'device',
			method: 'backup',
			settings: {
				notification: {
					email: { enabled: true, case: 'start', type: 'smtp', emails: 'test@example.com' },
				},
			},
		} as any;
		const initEvent: BackupInitEvent = { planId, backupId };

		it('should create a new backup record with "initializing" status and emit "backup_created" for a local backup', async () => {
			// Arrange
			mockBackupStore.getById.mockResolvedValue(null);
			mockPlanStore.hasActiveBackups.mockResolvedValue(false);
			mockPlanStore.getById.mockResolvedValue(mockPlan);
			mockBackupStore.create.mockImplementation(data =>
				Promise.resolve({ ...data, id: backupId, started: new Date() } as any)
			);

			// Act
			await backupEventService.onBackupInit(initEvent);

			// Assert
			expect(mockBackupStore.getById).toHaveBeenCalledWith(backupId);
			expect(mockPlanStore.hasActiveBackups).toHaveBeenCalledWith(planId);
			expect(mockBackupStore.create).toHaveBeenCalledWith(
				expect.objectContaining({
					id: backupId,
					planId,
					status: 'initializing',
					inProgress: true,
					sourceId: 'main',
					taskStats: null,
				})
			);
			expect(mockLocalAgent.emit).toHaveBeenCalledWith('backup_created', { planId, backupId });
		});

		it('should not emit "backup_created" for a new remote backup', async () => {
			// Arrange
			const remotePlan = { ...mockPlan, sourceId: 'remote-device-1' };
			mockBackupStore.getById.mockResolvedValue(null);
			mockPlanStore.hasActiveBackups.mockResolvedValue(false);
			mockPlanStore.getById.mockResolvedValue(remotePlan);
			mockBackupStore.create.mockResolvedValue({ id: backupId } as any);

			// Act
			await backupEventService.onBackupInit(initEvent);

			// Assert
			expect(mockLocalAgent.emit).not.toHaveBeenCalled();
		});

		it('should update an existing backup record on retry', async () => {
			// Arrange
			const existingBackup = { id: backupId, sourceId: 'main', inProgress: true, status: 'retrying' };
			mockBackupStore.getById.mockResolvedValue(existingBackup as any);

			// Act
			await backupEventService.onBackupInit(initEvent);

			// Assert
			expect(mockBackupStore.update).toHaveBeenCalledWith(backupId, {
				inProgress: true,
				status: 'retrying',
				ended: null,
			});
			expect(mockLocalAgent.emit).toHaveBeenCalledWith('backup_created', { planId, backupId });
			expect(mockBackupStore.create).not.toHaveBeenCalled();
		});

		it('should treat a remote retry as a retry without the "already running" error', async () => {
			const existingBackup = {
				id: backupId,
				sourceId: 'remote-device-1',
				inProgress: true,
				status: 'retrying',
			};
			mockBackupStore.getById.mockResolvedValue(existingBackup as any);

			await backupEventService.onBackupInit(initEvent);

			expect(mockBackupStore.update).toHaveBeenCalledWith(backupId, {
				inProgress: true,
				status: 'retrying',
				ended: null,
			});
			expect(mockPlanStore.hasActiveBackups).not.toHaveBeenCalled();
			expect(mockLocalAgent.emit).not.toHaveBeenCalled();
			expect(mockBackupStore.create).not.toHaveBeenCalled();
		});

		it.each([
			['completed', false],
			['failed', false],
			['cancelled', false],
			['cancelled', true],
		])('should not reopen a %s backup (inProgress: %s) on a late init', async (status, inProgress) => {
			const existingBackup = { id: backupId, sourceId: 'remote-device-1', inProgress, status };
			mockBackupStore.getById.mockResolvedValue(existingBackup as any);

			await backupEventService.onBackupInit(initEvent);

			expect(mockBackupStore.update).not.toHaveBeenCalled();
			expect(mockBackupStore.create).not.toHaveBeenCalled();
			expect(mockPlanStore.hasActiveBackups).not.toHaveBeenCalled();
			expect(mockLocalAgent.emit).not.toHaveBeenCalled();
		});

		it('should do nothing if a backup is already active for the plan', async () => {
			// Arrange
			mockBackupStore.getById.mockResolvedValue(null);
			mockPlanStore.hasActiveBackups.mockResolvedValue(true);

			// Act
			await backupEventService.onBackupInit(initEvent);

			// Assert
			expect(mockBackupStore.create).not.toHaveBeenCalled();
		});
	});

	describe('onBackupStart', () => {
		const planId = 'plan-123';
		const backupId = 'backup-abc';
		const mockPlan: PlanFull = {
			id: planId,
			title: 'Test Plan',
			sourceId: 'main',
			storageId: 'storage-xyz',
			sourceType: 'device',
			method: 'backup',
			settings: {
				notification: {
					email: { enabled: true, case: 'start', type: 'smtp', emails: 'test@example.com' },
				},
			},
		} as any;
		const mockSummary = { message_type: 'summary', total_files_processed: 10 } as any;
		const startEvent: BackupStartEvent = { planId, backupId, summary: mockSummary };

		it('should update the backup record with dry run summary and send notification', async () => {
			// Arrange
			mockBackupStore.update.mockResolvedValue({
				id: backupId,
				started: new Date(),
			} as any);
			mockPlanStore.getById.mockResolvedValue(mockPlan);

			// Act
			await backupEventService.onBackupStart(startEvent);

			// Assert
			expect(mockBackupStore.update).toHaveBeenCalledWith(backupId, {
				status: 'started',
				taskStats: mockSummary,
			});
			expect(mockBackupNotification.send).toHaveBeenCalledWith(
				mockPlan,
				'start',
				expect.objectContaining({ id: backupId, stats: mockSummary })
			);
		});

		it('should not send notification if plan has no notification settings', async () => {
			// Arrange
			const planNoNotif = { ...mockPlan, settings: {} } as any;
			mockBackupStore.update.mockResolvedValue({
				id: backupId,
				started: new Date(),
			} as any);
			mockPlanStore.getById.mockResolvedValue(planNoNotif);

			// Act
			await backupEventService.onBackupStart(startEvent);

			// Assert
			expect(mockBackupStore.update).toHaveBeenCalledWith(backupId, {
				status: 'started',
				taskStats: mockSummary,
			});
			expect(mockBackupNotification.send).not.toHaveBeenCalled();
		});
	});

	describe('onBackupComplete', () => {
		const planId = 'plan-123';
		const backupId = 'backup-abc';
		const mockPlan: PlanFull = {
			id: planId,
			settings: {
				notification: { email: { enabled: true, case: 'end' } },
			},
		} as any;
		const mockCompletionStats = { message_type: 'summary', total_duration: 120 } as any;

		beforeEach(() => {
			(fs.existsSync as jest.Mock).mockReturnValue(false);
			(fsPromises.readFile as jest.Mock).mockResolvedValue('{}');
		});

		it('should update backup status to "completed" and send notification on success', async () => {
			// Arrange
			mockPlanStore.getById.mockResolvedValue(mockPlan);
			mockBackupStore.update.mockResolvedValue({
				id: backupId,
				started: new Date(),
				completionStats: mockCompletionStats,
			} as any);
			const completeEvent = { planId, backupId, success: true, summary: mockCompletionStats };

			// Act
			await backupEventService.onBackupComplete(completeEvent);

			// Assert
			expect(mockBackupStore.update).toHaveBeenCalledWith(
				backupId,
				expect.objectContaining({
					inProgress: false,
					status: 'completed',
					success: true,
					completionStats: mockCompletionStats,
				})
			);
			expect(mockBackupNotification.send).toHaveBeenCalledWith(
				mockPlan,
				'success',
				expect.objectContaining({ stats: mockCompletionStats })
			);
		});

		it('should update backup status to "failed" on failure', async () => {
			// Arrange
			mockPlanStore.getById.mockResolvedValue(mockPlan);
			mockBackupStore.update.mockResolvedValue({ id: backupId } as any);
			const completeEvent = { planId, backupId, success: false, summary: mockCompletionStats };

			// Act
			await backupEventService.onBackupComplete(completeEvent);

			// Assert
			expect(mockBackupStore.update).toHaveBeenCalledWith(
				backupId,
				expect.objectContaining({
					status: 'failed',
					success: false,
				})
			);
		});

		it('should send a failure notification and call afterPermanentFailure on failure', async () => {
			// Arrange
			mockPlanStore.getById.mockResolvedValue(mockPlan);
			mockBackupStore.update.mockResolvedValue({ id: backupId, started: new Date() } as any);
			const afterSpy = jest.spyOn(backupEventService, 'afterPermanentFailure');

			// Act
			await backupEventService.onBackupComplete({
				planId,
				backupId,
				success: false,
				error: 'repository does not exist',
			});

			// Assert
			expect(mockBackupNotification.send).toHaveBeenCalledTimes(1);
			expect(mockBackupNotification.send).toHaveBeenCalledWith(
				mockPlan,
				'failure',
				expect.objectContaining({ id: backupId, error: 'repository does not exist' })
			);
			expect(afterSpy).toHaveBeenCalledWith(planId, backupId, 'repository does not exist');
		});

		it('should use the stored error, then a default text, when the event has no error', async () => {
			// Arrange
			mockPlanStore.getById.mockResolvedValue(mockPlan);
			mockBackupStore.update
				.mockResolvedValueOnce({ id: backupId, errorMsg: 'stored error' } as any)
				.mockResolvedValueOnce({ id: backupId, errorMsg: null } as any);

			// Act
			await backupEventService.onBackupComplete({ planId, backupId, success: false });
			await backupEventService.onBackupComplete({ planId, backupId, success: false });

			// Assert
			const errors = mockBackupNotification.send.mock.calls.map(c => (c[2] as any).error);
			expect(errors).toEqual(['stored error', 'Unknown error']);
		});

		it('should send one failure notification for the agent order complete, error, failed', async () => {
			// Arrange: a store that keeps the row between events
			let row: any = { id: backupId, status: 'started', inProgress: true, started: new Date() };
			mockBackupStore.getById.mockImplementation(async () => row);
			mockBackupStore.update.mockImplementation(async (_id: string, data: any) => {
				row = { ...row, ...data };
				return row;
			});
			mockPlanStore.getById.mockResolvedValue(mockPlan);

			// Act
			await backupEventService.onBackupComplete({
				planId,
				backupId,
				success: false,
				error: 'boom',
			});
			await backupEventService.onBackupError({ planId, backupId, error: 'boom' });
			await backupEventService.onBackupFailure({ planId, backupId, error: 'boom' });

			// Assert
			expect(mockBackupNotification.send).toHaveBeenCalledTimes(1);
			expect(mockBackupNotification.send).toHaveBeenCalledWith(
				mockPlan,
				'failure',
				expect.objectContaining({ error: 'boom' })
			);
			expect(row.status).toBe('failed');
			expect(row.inProgress).toBe(false);
		});

		it('should read summary from progress file if not provided in event', async () => {
			// Arrange
			const progressFileData = JSON.stringify({
				events: [{ resticData: mockCompletionStats }],
			});
			(fs.existsSync as jest.Mock).mockReturnValue(true);
			(fsPromises.readFile as jest.Mock).mockResolvedValue(progressFileData);
			mockPlanStore.getById.mockResolvedValue(mockPlan);
			mockBackupStore.update.mockResolvedValue({ id: backupId } as any);
			const completeEvent = { planId, backupId, success: true, summary: undefined };

			// Act
			await backupEventService.onBackupComplete(completeEvent);

			// Assert
			expect(fsPromises.readFile).toHaveBeenCalledWith(
				expect.stringContaining(`backup-${backupId}.json`),
				'utf8'
			);
			expect(mockBackupStore.update).toHaveBeenCalledWith(
				backupId,
				expect.objectContaining({
					completionStats: mockCompletionStats,
				})
			);
		});

		it('should keep success and store the restic warning in errorMsg', async () => {
			const progressFileData = JSON.stringify({
				events: [
					{ action: 'BACKUP_WARNING', error: 'Some files could not be read' },
					{ resticData: mockCompletionStats },
				],
			});
			(fs.existsSync as jest.Mock).mockReturnValue(true);
			(fsPromises.readFile as jest.Mock).mockResolvedValue(progressFileData);
			mockPlanStore.getById.mockResolvedValue(mockPlan);
			mockBackupStore.update.mockResolvedValue({ id: backupId } as any);

			await backupEventService.onBackupComplete({ planId, backupId, success: true });

			expect(mockBackupStore.update).toHaveBeenCalledWith(
				backupId,
				expect.objectContaining({
					status: 'completed',
					success: true,
					errorMsg: 'Some files could not be read',
				})
			);
		});

		it('should join all distinct warnings and pass them to the success notification', async () => {
			const progressFileData = JSON.stringify({
				events: [
					{ action: 'BACKUP_WARNING', error: 'Guest quiesce was unavailable' },
					{ action: 'BACKUP_WARNING', error: 'Some files could not be read' },
					{ action: 'BACKUP_WARNING', error: 'Guest quiesce was unavailable' },
				],
			});
			(fs.existsSync as jest.Mock).mockReturnValue(true);
			(fsPromises.readFile as jest.Mock).mockResolvedValue(progressFileData);
			mockPlanStore.getById.mockResolvedValue(mockPlan);
			const joined = 'Guest quiesce was unavailable\nSome files could not be read';
			mockBackupStore.update.mockResolvedValue({ id: backupId, errorMsg: joined } as any);

			await backupEventService.onBackupComplete({ planId, backupId, success: true });

			expect(mockBackupStore.update).toHaveBeenCalledWith(
				backupId,
				expect.objectContaining({ status: 'completed', errorMsg: joined })
			);
			expect(mockBackupNotification.send).toHaveBeenCalledWith(
				mockPlan,
				'success',
				expect.objectContaining({ warning: joined })
			);
		});

		it('should use the event warning when there is no local progress file', async () => {
			(fs.existsSync as jest.Mock).mockReturnValue(false);
			mockPlanStore.getById.mockResolvedValue(mockPlan);
			mockBackupStore.update.mockResolvedValue({ id: backupId } as any);

			await backupEventService.onBackupComplete({
				planId,
				backupId,
				success: true,
				warning: 'The VM snapshot could not be merged: boom',
			});

			expect(mockBackupStore.update).toHaveBeenCalledWith(
				backupId,
				expect.objectContaining({ errorMsg: 'The VM snapshot could not be merged: boom' })
			);
		});

		it('should keep plan_size and mirrors_size written before the completion', async () => {
			mockBackupStore.getById.mockResolvedValue({
				id: backupId,
				inProgress: true,
				status: 'started',
				completionStats: { plan_size: 2048, mirrors_size: 512 },
			} as any);
			mockPlanStore.getById.mockResolvedValue(mockPlan);
			mockBackupStore.update.mockResolvedValue({ id: backupId } as any);

			await backupEventService.onBackupComplete({
				planId,
				backupId,
				success: true,
				summary: mockCompletionStats,
			});

			expect(mockBackupStore.update).toHaveBeenCalledWith(
				backupId,
				expect.objectContaining({
					errorMsg: null,
					completionStats: { ...mockCompletionStats, plan_size: 2048, mirrors_size: 512 },
				})
			);
		});

		it('should keep other keys written before the completion', async () => {
			const verdict = { verdict: 'suspicious', checkedBy: 'server' };
			mockBackupStore.getById.mockResolvedValue({
				id: backupId,
				inProgress: true,
				status: 'started',
				completionStats: { anomaly: verdict },
			} as any);
			mockPlanStore.getById.mockResolvedValue(mockPlan);
			mockBackupStore.update.mockResolvedValue({ id: backupId } as any);

			await backupEventService.onBackupComplete({
				planId,
				backupId,
				success: true,
				summary: mockCompletionStats,
			});

			expect(mockBackupStore.update).toHaveBeenCalledWith(
				backupId,
				expect.objectContaining({
					completionStats: { ...mockCompletionStats, anomaly: verdict },
				})
			);
		});

		it('should skip a replayed completion for an already finalized backup', async () => {
			// Arrange
			mockBackupStore.getById.mockResolvedValue({
				id: backupId,
				status: 'completed',
				inProgress: false,
			} as any);
			const completeEvent = { planId, backupId, success: true, summary: mockCompletionStats };

			// Act
			await backupEventService.onBackupComplete(completeEvent);

			// Assert
			expect(mockBackupStore.update).not.toHaveBeenCalled();
			expect(mockBackupNotification.send).not.toHaveBeenCalled();
		});

		it('should use occurredAt for the ended time when present', async () => {
			// Arrange
			mockPlanStore.getById.mockResolvedValue(mockPlan);
			mockBackupStore.update.mockResolvedValue({ id: backupId } as any);
			const occurredAt = 1700000000;
			const completeEvent = {
				planId,
				backupId,
				success: true,
				summary: mockCompletionStats,
				occurredAt,
			};

			// Act
			await backupEventService.onBackupComplete(completeEvent);

			// Assert
			expect(mockBackupStore.update).toHaveBeenCalledWith(
				backupId,
				expect.objectContaining({ ended: new Date(occurredAt * 1000) })
			);
		});
	});

	describe('onBackupError', () => {
		it('should update the backup status to "retrying" and log the error', async () => {
			// Arrange
			const planId = 'plan-123';
			const backupId = 'backup-abc';
			const error = 'A transient error occurred.';
			mockBackupStore.update.mockResolvedValue({ id: backupId } as any);

			// Act
			await backupEventService.onBackupError({ planId, backupId, error });

			// Assert
			expect(mockBackupStore.update).toHaveBeenCalledWith(backupId, {
				status: 'retrying',
				errorMsg: error,
			});
		});

		it('should not reopen a finalized backup', async () => {
			// Arrange
			mockBackupStore.getById.mockResolvedValue({
				id: 'backup-abc',
				status: 'failed',
				inProgress: false,
			} as any);

			// Act
			await backupEventService.onBackupError({
				planId: 'plan-123',
				backupId: 'backup-abc',
				error: 'late error',
			});

			// Assert
			expect(mockBackupStore.update).not.toHaveBeenCalled();
		});
	});

	describe('onBackupFailure', () => {
		const planId = 'plan-123';
		const backupId = 'backup-abc';
		const error = 'Permanently failed after multiple retries.';
		const mockPlan: PlanFull = {
			id: planId,
			settings: {
				notification: { email: { enabled: true, case: 'failure' } },
			},
		} as any;

		it('should mark backup as "failed", send notification, and call afterPermanentFailure', async () => {
			// Arrange
			mockPlanStore.getById.mockResolvedValue(mockPlan);
			mockBackupStore.update.mockResolvedValue({ id: backupId, started: new Date() } as any);
			const afterFailureSpy = jest
				.spyOn(backupEventService, 'afterPermanentFailure')
				.mockResolvedValue();

			// Act
			await backupEventService.onBackupFailure({ planId, backupId, error });

			// Assert
			expect(mockBackupStore.update).toHaveBeenCalledWith(
				backupId,
				expect.objectContaining({
					status: 'failed',
					errorMsg: error,
					success: false,
					inProgress: false,
				})
			);
			expect(mockBackupNotification.send).toHaveBeenCalledWith(
				mockPlan,
				'failure',
				expect.objectContaining({ id: backupId, error })
			);
			expect(afterFailureSpy).toHaveBeenCalledWith(planId, backupId, error);
		});
	});

	describe('cancelled backups', () => {
		const planId = 'plan-123';
		const backupId = 'backup-abc';

		const markRowCancelled = () =>
			mockBackupStore.getById.mockResolvedValue({ id: backupId, status: 'cancelled' } as any);

		describe('onBackupCancelled', () => {
			it('should mark the backup as "cancelled" and end it', async () => {
				// Arrange
				mockBackupStore.update.mockResolvedValue({ id: backupId } as any);

				// Act
				await backupEventService.onBackupCancelled({ planId, backupId });

				// Assert
				expect(mockBackupStore.update).toHaveBeenCalledWith(
					backupId,
					expect.objectContaining({
						status: 'cancelled',
						success: false,
						inProgress: false,
					})
				);
			});
		});

		describe('guard against late failure events', () => {
			it('should ignore onBackupStart for a cancelled backup', async () => {
				// Arrange
				markRowCancelled();

				// Act
				await backupEventService.onBackupStart({ planId, backupId, summary: {} } as any);

				// Assert
				expect(mockBackupStore.update).not.toHaveBeenCalled();
			});

			it('should ignore a failed onBackupComplete for a cancelled backup', async () => {
				// Arrange
				markRowCancelled();

				// Act
				await backupEventService.onBackupComplete({ planId, backupId, success: false } as any);

				// Assert
				expect(mockBackupStore.update).not.toHaveBeenCalled();
			});

			it('should still record a genuine success for a cancelled backup', async () => {
				// Arrange
				markRowCancelled();
				mockBackupStore.update.mockResolvedValue({ id: backupId } as any);

				// Act
				await backupEventService.onBackupComplete({ planId, backupId, success: true } as any);

				// Assert
				expect(mockBackupStore.update).toHaveBeenCalledWith(
					backupId,
					expect.objectContaining({ status: 'completed' })
				);
			});

			it('should ignore onBackupError for a cancelled backup', async () => {
				// Arrange
				markRowCancelled();

				// Act
				await backupEventService.onBackupError({ planId, backupId, error: 'killed' });

				// Assert
				expect(mockBackupStore.update).not.toHaveBeenCalled();
			});

			it('should ignore onBackupFailure for a cancelled backup', async () => {
				// Arrange
				markRowCancelled();

				// Act
				await backupEventService.onBackupFailure({ planId, backupId, error: 'killed' });

				// Assert
				expect(mockBackupStore.update).not.toHaveBeenCalled();
			});

			it('should record a failure normally when the backup was not cancelled', async () => {
				// Arrange
				mockBackupStore.getById.mockResolvedValue({ id: backupId, status: 'started' } as any);
				mockBackupStore.update.mockResolvedValue({ id: backupId } as any);

				// Act
				await backupEventService.onBackupError({ planId, backupId, error: 'real failure' });

				// Assert
				expect(mockBackupStore.update).toHaveBeenCalledWith(backupId, {
					status: 'retrying',
					errorMsg: 'real failure',
				});
			});
		});
	});

	describe('onBackupStatsUpdate', () => {
		it('should merge plan_size and mirrors_size into the backup completionStats', async () => {
			mockBackupStore.getById.mockResolvedValue({
				id: 'backup-abc',
				completionStats: { message_type: 'summary', data_added: 10 },
			} as any);

			await backupEventService.onBackupStatsUpdate({
				planId: 'plan-123',
				backupId: 'backup-abc',
				total_size: 1024,
				snapshots: ['snap1'],
				mirrors: [
					{ replicationId: 'r1', storageId: 's1', storagePath: '', size: 100, snapshots: [] },
					{ replicationId: 'r2', storageId: 's2', storagePath: '', size: 50, snapshots: [] },
				],
			});

			expect(mockBackupStore.update).toHaveBeenCalledWith('backup-abc', {
				completionStats: {
					message_type: 'summary',
					data_added: 10,
					plan_size: 1024,
					mirrors_size: 150,
				},
			});
		});

		it('should update plan stats if data is valid', async () => {
			// Arrange
			const statsEvent = {
				planId: 'plan-123',
				backupId: 'backup-abc',
				total_size: 1024,
				snapshots: ['snap1', 'snap2'],
			};

			// Act
			await backupEventService.onBackupStatsUpdate(statsEvent);

			// Assert
			expect(mockPlanStore.update).toHaveBeenCalledWith(
				'plan-123',
				expect.objectContaining({
					stats: {
						size: 1024,
						snapshots: ['snap1', 'snap2'],
					},
				})
			);
		});

		it('should not move lastBackupTime backwards for a replayed late event', async () => {
			// Arrange
			const occurredAt = 1700000000;
			mockPlanStore.getById.mockResolvedValue({
				id: 'plan-123',
				lastBackupTime: new Date((occurredAt + 3600) * 1000),
			} as any);
			const statsEvent = {
				planId: 'plan-123',
				backupId: 'backup-abc',
				total_size: 1024,
				snapshots: ['snap1'],
				occurredAt,
			};

			// Act
			await backupEventService.onBackupStatsUpdate(statsEvent as any);

			// Assert
			expect(mockPlanStore.update).toHaveBeenCalledWith(
				'plan-123',
				expect.not.objectContaining({ lastBackupTime: expect.anything() })
			);
		});

		it('should set lastBackupTime from occurredAt when it is newer', async () => {
			// Arrange
			const occurredAt = 1700000000;
			mockPlanStore.getById.mockResolvedValue({
				id: 'plan-123',
				lastBackupTime: new Date((occurredAt - 3600) * 1000),
			} as any);
			const statsEvent = {
				planId: 'plan-123',
				backupId: 'backup-abc',
				total_size: 1024,
				snapshots: ['snap1'],
				occurredAt,
			};

			// Act
			await backupEventService.onBackupStatsUpdate(statsEvent as any);

			// Assert
			expect(mockPlanStore.update).toHaveBeenCalledWith(
				'plan-123',
				expect.objectContaining({ lastBackupTime: new Date(occurredAt * 1000) })
			);
		});
	});

	describe('onPruneEnd', () => {
		it('should update plan stats on successful prune', async () => {
			// Arrange
			const pruneEvent = {
				planId: 'plan-123',
				success: true,
				stats: {
					total_size: 512,
					snapshots: ['snap1'],
				},
			};

			// Act
			await backupEventService.onPruneEnd(pruneEvent);

			// Assert
			expect(mockPlanStore.update).toHaveBeenCalledWith(
				'plan-123',
				expect.objectContaining({
					stats: {
						size: 512,
						snapshots: ['snap1'],
					},
				})
			);
		});

		it('should not update plan stats if prune failed', async () => {
			// Arrange
			const pruneEvent = {
				planId: 'plan-123',
				success: false,
				error: 'Prune operation failed.',
			};

			// Act
			await backupEventService.onPruneEnd(pruneEvent);

			// Assert
			expect(mockPlanStore.update).not.toHaveBeenCalled();
		});
	});

	describe('plan mirror stats', () => {
		const mirrors = [{ replicationId: 'r1', storageId: 's1', storagePath: 'p', size: 10, snapshots: ['m1'] }];

		it('keeps the mirror stats when a backup updates the plan stats', async () => {
			mockPlanStore.getById.mockResolvedValue({ id: 'plan-123', stats: { size: 1, snapshots: [], mirrors } } as any);

			await backupEventService.onBackupStatsUpdate({
				planId: 'plan-123',
				backupId: 'backup-abc',
				total_size: 1024,
				snapshots: ['snap1'],
			});

			expect(mockPlanStore.update).toHaveBeenCalledWith(
				'plan-123',
				expect.objectContaining({ stats: { size: 1024, snapshots: ['snap1'], mirrors } })
			);
		});

		it('keeps the mirror stats when a prune updates the plan stats', async () => {
			mockPlanStore.getById.mockResolvedValue({ id: 'plan-123', stats: { size: 1, snapshots: [], mirrors } } as any);

			await backupEventService.onPruneEnd({
				planId: 'plan-123',
				success: true,
				stats: { total_size: 512, snapshots: ['snap1'] },
			});

			expect(mockPlanStore.update).toHaveBeenCalledWith(
				'plan-123',
				expect.objectContaining({ stats: { size: 512, snapshots: ['snap1'], mirrors } })
			);
		});

		it('records the mirror stats of a plan that has no stats yet', async () => {
			mockPlanStore.getById.mockResolvedValue({ id: 'plan-123', stats: null } as any);

			await backupEventService.onReplicationStatsUpdate({ planId: 'plan-123', backupId: 'backup-abc', mirrors });

			expect(mockPlanStore.update).toHaveBeenCalledWith('plan-123', {
				stats: { size: 0, snapshots: [], mirrors },
			});
		});
	});
});
