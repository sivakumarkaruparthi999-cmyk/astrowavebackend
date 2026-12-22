import { queryPostgres, queryPostgresSingle } from '../config/db.js';
import { CallSession } from '../models/mongo/CallSession.js';
import { getSocketServer, markConsultationEnded } from '../websocket/socket.server.js';
import { Server as SocketIOServer } from 'socket.io';
import mongoose from 'mongoose';
import { getPlatformBillingConfig } from './platform-config.service.js';

export interface BillingResult {
  billingId: string;
  consultationId: string;
  billedDurationSeconds: number;
  billedMinutes: number;
  grossAmount: number;
  platformFee: number;
  astrologerEarnings: number;
  currency: string;
  status: string;
}

export class BillingService {
  private static schedulerInterval: NodeJS.Timeout | null = null;
  private static isTickProcessing: boolean = false;

  /**
   * Start server-side periodic continuous billing scheduler (ticks every 5 seconds)
   */
  static startBillingScheduler(io?: SocketIOServer): void {
    if (this.schedulerInterval) {
      return;
    }

    console.log('[BILLING] Starting authoritative continuous billing engine (5s interval)');
    this.schedulerInterval = setInterval(async () => {
      if (this.isTickProcessing) return;
      this.isTickProcessing = true;
      try {
        await this.processBillingCycle(io);
      } catch (loopErr) {
        console.error('[BILLING] Error in billing scheduler loop:', loopErr);
      } finally {
        this.isTickProcessing = false;
      }
    }, 5000);
  }

  /**
   * Executes one authoritative 3-stage wallet monitoring & billing cycle across all ACTIVE consultations:
   * - Stage 1: Low balance warning (when remaining seconds <= lowBalanceWarningSeconds)
   * - Stage 2: Automatic in-session recharge panel trigger + payment grace period pause when insufficient
   * - Stage 3: Graceful session end when payment grace period expires without sufficient recharge
   */
  static async processBillingCycle(ioOverride?: SocketIOServer): Promise<void> {
    const config = await getPlatformBillingConfig();
    const activeConsultations = await queryPostgres(
      `SELECT c.id, c.user_id, c.astrologer_id, c.rate_per_minute, c.start_time,
              c.astrologer_joined_at, c.last_billed_minute, c.total_amount, c.type,
              c.billing_paused_at, c.total_paused_seconds, c.recharge_grace_until,
              c.low_balance_warned_at, c.pause_reason,
              c.billing_mode, c.muhurat_order_id, c.included_duration_seconds, c.consumed_duration_seconds,
              COALESCE(w.balance, 0) AS wallet_balance
       FROM consultations c
       LEFT JOIN wallets w ON w.user_id = c.user_id
       WHERE c.state = 'ACTIVE' AND c.astrologer_joined_at IS NOT NULL`
    );

    if (!activeConsultations || activeConsultations.length === 0) {
      return;
    }

    const effectiveIo = ioOverride || getSocketServer();

    for (const cons of activeConsultations) {
      try {
        const ratePerMinute = Math.max(1, Number(cons.rate_per_minute || 20));
        const currentWalletBalance = Math.max(0, Number(cons.wallet_balance || 0));

        // Handle active recharge / insufficient-balance grace hold
        if (cons.billing_paused_at || cons.recharge_grace_until) {
          const graceUntilMs = cons.recharge_grace_until
            ? new Date(cons.recharge_grace_until).getTime()
            : null;
          const graceExpired = graceUntilMs !== null && Date.now() >= graceUntilMs;

          // Auto-resume if customer recharged sufficiently via external webhook before expiry
          if (currentWalletBalance >= ratePerMinute && cons.pause_reason === 'insufficient_balance_grace') {
            const addedPause = cons.billing_paused_at
              ? Math.max(0, Math.floor((Date.now() - new Date(cons.billing_paused_at).getTime()) / 1000))
              : 0;
            const nextPaused = Number(cons.total_paused_seconds || 0) + addedPause;
            await queryPostgres(
              `UPDATE consultations
               SET billing_paused_at = NULL,
                   recharge_grace_until = NULL,
                   low_balance_warned_at = NULL,
                   pause_reason = NULL,
                   total_paused_seconds = $1,
                   updated_at = NOW()
               WHERE id = $2`,
              [nextPaused, cons.id]
            );
            const remainingSeconds = Math.max(0, Math.floor((currentWalletBalance / ratePerMinute) * 60));
            if (effectiveIo) {
              effectiveIo
                .to(`consultation_${cons.id}`)
                .to(`user_${cons.user_id}`)
                .to(`user_${cons.astrologer_id}`)
                .emit('consultation_recharge_completed', {
                  consultationId: cons.id,
                  walletBalance: currentWalletBalance,
                  remainingSeconds,
                  totalPausedSeconds: nextPaused,
                  isPaused: false,
                });
            }
          } else if (graceExpired) {
            // Stage 3: Grace period expired without recharge -> settle billable time & terminate gracefully
            const pausedSecs = cons.billing_paused_at
              ? Math.max(0, Math.floor((Date.now() - new Date(cons.billing_paused_at).getTime()) / 1000))
              : 0;
            const totalPaused = Number(cons.total_paused_seconds || 0) + pausedSecs;
            const wallSinceJoin = Math.max(
              0,
              Math.floor((Date.now() - new Date(cons.astrologer_joined_at).getTime()) / 1000)
            );
            const billableSeconds = Math.max(0, wallSinceJoin - totalPaused);

            await queryPostgres(
              `UPDATE consultations
               SET billing_paused_at = NULL,
                   recharge_grace_until = NULL,
                   pause_reason = NULL,
                   total_paused_seconds = $1,
                   updated_at = NOW()
               WHERE id = $2`,
              [totalPaused, cons.id]
            );

            if (effectiveIo) {
              const lowBalPayload = {
                consultationId: cons.id,
                stage: 'EXPIRED',
                message: 'Grace period expired without sufficient recharge. Session ended cleanly with history preserved.',
                walletBalance: currentWalletBalance,
                balance: currentWalletBalance,
              };
              effectiveIo
                .to(`consultation_${cons.id}`)
                .to(`user_${cons.user_id}`)
                .to(`user_${cons.astrologer_id}`)
                .emit('insufficient_balance', lowBalPayload);
            }

            await this.endAndBillConsultation({
              consultationId: cons.id,
              callerUserId: cons.user_id,
              durationSeconds: billableSeconds,
            }).catch((e) => console.error('[BILLING] Error auto-settling expired grace session:', e));
            continue;
          } else if (graceUntilMs !== null && effectiveIo) {
            const graceRemainingSeconds = Math.max(0, Math.ceil((graceUntilMs - Date.now()) / 1000));
            effectiveIo
              .to(`consultation_${cons.id}`)
              .to(`user_${cons.user_id}`)
              .to(`user_${cons.astrologer_id}`)
              .emit('consultation_recharge_paused', {
                consultationId: cons.id,
                isPaused: true,
                reason: cons.pause_reason || 'in_session_recharge',
                graceUntil: new Date(graceUntilMs).toISOString(),
                graceSeconds: graceRemainingSeconds,
                walletBalance: currentWalletBalance,
                ratePerMinute,
              });
          }
          continue;
        }

        const tickResult = await queryPostgresSingle(
          'SELECT * FROM bill_consultation_minute_tick_atomic($1, 75.00)',
          [cons.id]
        );

        if (!tickResult) continue;

        const {
          status,
          consultation_id,
          user_id,
          astrologer_id,
          elapsed_seconds,
          billed_minute,
          incremental_charge,
          total_charged,
          wallet_balance,
        } = tickResult;

        const latestBalance = Math.max(0, Number(wallet_balance ?? currentWalletBalance));

        if (status === 'INCLUDED_FREE' || status === 'INCLUDED_LIMIT_REACHED') {
          const includedLimit = Math.max(60, Number(cons.included_duration_seconds || 300));
          const usedTotal = Math.min(includedLimit, Math.max(0, Number(elapsed_seconds || 0)));
          const includedRemaining = Math.max(0, includedLimit - usedTotal);

          if (cons.muhurat_order_id) {
            await queryPostgres(
              `UPDATE muhurat_orders
               SET consultation_status = $1,
                   consultation_duration_seconds = GREATEST(consultation_duration_seconds, $2),
                   updated_at = NOW()
               WHERE id = $3`,
              [status === 'INCLUDED_LIMIT_REACHED' ? 'COMPLETED' : 'IN_PROGRESS', usedTotal, cons.muhurat_order_id]
            ).catch(() => {});
          }

          if (effectiveIo) {
            const tickPayload = {
              consultationId: consultation_id,
              billingMode: 'MUHURAT_INCLUDED_CONSULTATION',
              muhuratOrderId: cons.muhurat_order_id || null,
              elapsedSeconds: usedTotal,
              includedDurationSeconds: includedLimit,
              remainingSeconds: includedRemaining,
              billedMinute: 0,
              incrementalCharge: 0,
              totalCharged: 0,
              remainingBalance: latestBalance,
              walletBalance: latestBalance,
              ratePerMinute: 0,
              currency: 'INR',
            };
            effectiveIo.to(`consultation_${consultation_id}`).emit('consultation_tick', tickPayload);
            effectiveIo.to(`user_${user_id}`).emit('consultation_tick', tickPayload);
            effectiveIo.to(`user_${astrologer_id}`).emit('consultation_tick', tickPayload);
          }

          if (status === 'INCLUDED_LIMIT_REACHED') {
            await this.endAndBillConsultation({
              consultationId: consultation_id,
              callerUserId: user_id,
              durationSeconds: Math.max(0, usedTotal - Number(cons.consumed_duration_seconds || 0)),
            }).catch((e) => console.error('[BILLING] Error ending included 5-min Muhurat call:', e));
          }
          continue;
        }

        const remainingSeconds = Math.max(0, Math.floor((latestBalance / ratePerMinute) * 60));

        if (status === 'SUCCESS') {
          console.log(
            `[BILLING] Minute tick charged: consultationId=${consultation_id}, billedMinute=${billed_minute}, incremental=₹${incremental_charge}, totalCharged=₹${total_charged}, newWallet=₹${latestBalance}`
          );

          if (effectiveIo) {
            effectiveIo.to(`user_${user_id}`).emit('wallet_updated', {
              balance: latestBalance,
              currency: 'INR',
            });

            const tickPayload = {
              consultationId: consultation_id,
              elapsedSeconds: Number(elapsed_seconds),
              billedMinute: Number(billed_minute),
              incrementalCharge: Number(incremental_charge),
              totalCharged: Number(total_charged),
              remainingBalance: latestBalance,
              walletBalance: latestBalance,
              remainingSeconds,
              ratePerMinute,
              totalPausedSeconds: Number(cons.total_paused_seconds || 0),
              currency: 'INR',
            };
            effectiveIo.to(`consultation_${consultation_id}`).emit('consultation_tick', tickPayload);
            effectiveIo.to(`user_${user_id}`).emit('consultation_tick', tickPayload);
            effectiveIo.to(`user_${astrologer_id}`).emit('consultation_tick', tickPayload);
          }
        }

        if (status === 'INSUFFICIENT_BALANCE') {
          // Enter Stage 2 grace hold instead of disconnecting immediately
          const graceUntil = new Date(Date.now() + config.paymentGraceSeconds * 1000).toISOString();
          await queryPostgres(
            `UPDATE consultations
             SET billing_paused_at = COALESCE(billing_paused_at, NOW()),
                 recharge_grace_until = COALESCE(recharge_grace_until, $1::timestamptz),
                 pause_reason = 'insufficient_balance_grace',
                 updated_at = NOW()
             WHERE id = $2`,
            [graceUntil, consultation_id]
          );

          if (effectiveIo) {
            const payload = {
              consultationId: consultation_id,
              stage: 'RECHARGE_REQUIRED',
              isPaused: true,
              reason: 'insufficient_balance_grace',
              graceSeconds: config.paymentGraceSeconds,
              graceUntil,
              walletBalance: latestBalance,
              ratePerMinute,
              remainingSeconds: 0,
              message: `Wallet balance (₹${latestBalance.toFixed(2)}) reached limit. Complete recharge within ${config.paymentGraceSeconds}s to continue seamlessly.`,
            };
            effectiveIo.to(`user_${user_id}`).emit('wallet_recharge_required', payload);
            effectiveIo
              .to(`consultation_${consultation_id}`)
              .to(`user_${user_id}`)
              .to(`user_${astrologer_id}`)
              .emit('consultation_recharge_paused', payload);
          }
          continue;
        }

        // Proactive Stage 1 (Low Balance Warning) & Stage 2 (Recharge Required) thresholds
        if (remainingSeconds <= config.rechargeTriggerSeconds) {
          if (effectiveIo) {
            effectiveIo.to(`user_${user_id}`).emit('wallet_recharge_required', {
              consultationId: consultation_id,
              stage: 'RECHARGE_REQUIRED',
              isPaused: false,
              remainingSeconds,
              walletBalance: latestBalance,
              ratePerMinute,
              graceSeconds: config.paymentGraceSeconds,
              message: `Only ${remainingSeconds}s of talk/chat time left! Recharge now to continue uninterrupted.`,
            });
          }
        } else if (remainingSeconds <= config.lowBalanceWarningSeconds && !cons.low_balance_warned_at) {
          await queryPostgres(
            `UPDATE consultations SET low_balance_warned_at = NOW(), updated_at = NOW() WHERE id = $1`,
            [consultation_id]
          );
          if (effectiveIo) {
            effectiveIo.to(`user_${user_id}`).emit('wallet_low_balance_warning', {
              consultationId: consultation_id,
              stage: 'LOW_BALANCE_WARNING',
              remainingSeconds,
              walletBalance: latestBalance,
              ratePerMinute,
              message: `Low wallet balance: approx. ${Math.ceil(remainingSeconds / 60)} min left.`,
            });
          }
        }
      } catch (itemErr) {
        console.error(`[BILLING] Error executing tick for consultation ${cons.id}:`, itemErr);
      }
    }
  }

  /**
   * Stop billing scheduler
   */
  static stopBillingScheduler(): void {
    if (this.schedulerInterval) {
      clearInterval(this.schedulerInterval);
      this.schedulerInterval = null;
      console.log('[BILLING] Authoritative continuous billing engine stopped');
    }
  }

  /**
   * End and bill consultation atomically (Final Reconciliation)
   */
  static async endAndBillConsultation(params: {
    consultationId: string;
    callerUserId: string;
    callerRole?: string;
    durationSeconds?: number;
    idempotencyKey?: string;
  }): Promise<BillingResult> {
    const { consultationId, callerUserId, callerRole, durationSeconds, idempotencyKey } = params;

    const consultation = await queryPostgresSingle('SELECT * FROM consultations WHERE id = $1', [consultationId]);
    if (!consultation) {
      throw new Error(`Consultation ${consultationId} not found`);
    }

    // Ownership check: Caller must be the assigned customer, assigned astrologer, or admin
    if (!callerUserId) {
      throw new Error('Unauthorized: Authentication required to end or bill consultation');
    }
    const isCustomer = consultation.user_id === callerUserId;
    const isAstrologer = consultation.astrologer_id === callerUserId;
    const isAdmin = callerRole === 'admin' || callerRole === 'super_admin';

    if (!isCustomer && !isAstrologer && !isAdmin) {
      throw new Error('Unauthorized: You are not authorized to end or bill this consultation');
    }

    // If consultation already ended and billed, return existing billing
    if (consultation.state === 'ENDED') {
      markConsultationEnded(consultationId);
      const existingBilling = await queryPostgresSingle(
        'SELECT * FROM consultation_billing WHERE consultation_id = $1',
        [consultationId]
      );
      if (existingBilling) {
        return {
          billingId: existingBilling.id,
          consultationId,
          billedDurationSeconds: Number(existingBilling.billed_duration_seconds),
          billedMinutes: Number(existingBilling.billed_minutes),
          grossAmount: Number(existingBilling.gross_amount),
          platformFee: Number(existingBilling.platform_fee),
          astrologerEarnings: Number(existingBilling.astrologer_earnings),
          currency: existingBilling.currency || 'INR',
          status: existingBilling.status,
        };
      }
    }

    // Reconcile duration safely
    let isConnectedCall = false;
    let reconciledSeconds = 0;

    // 1. Check MongoDB session if available
    try {
      if (mongoose.connection && mongoose.connection.readyState === 1) {
        const callSession = await CallSession.findOne({ consultationId }).sort({ createdAt: -1 });
        if (callSession) {
          if (callSession.connectedAt || callSession.status === 'connected' || callSession.durationSeconds > 0) {
            isConnectedCall = true;
            reconciledSeconds = callSession.durationSeconds;
          }
        }
      }
    } catch (e) {
      // MongoDB lookup error shouldn't block billing
    }

    // 2. Check PostgreSQL astrologer_joined_at strictly and subtract any payment pause duration
    const effectiveJoinedAt = consultation.astrologer_joined_at;
    const accumulatedPausedSeconds = Number(consultation.total_paused_seconds || 0);
    const activePauseSeconds = consultation.billing_paused_at
      ? Math.max(0, Math.floor((Date.now() - new Date(consultation.billing_paused_at).getTime()) / 1000))
      : 0;
    const totalPausedSeconds = accumulatedPausedSeconds + activePauseSeconds;

    if (effectiveJoinedAt) {
      isConnectedCall = true;
      const rawWallClockSeconds = Math.max(0, Math.floor((Date.now() - new Date(effectiveJoinedAt).getTime()) / 1000));
      const billableWallClockSeconds = Math.max(0, rawWallClockSeconds - totalPausedSeconds);
      reconciledSeconds = Math.max(reconciledSeconds, billableWallClockSeconds);
    } else {
      // Astrologer NEVER entered/connected the consultation: amount must NOT be deducted
      isConnectedCall = false;
      reconciledSeconds = 0;
    }

    // 3. Check client-reported duration only if astrologer joined or session started
    if (effectiveJoinedAt && durationSeconds !== undefined && durationSeconds > 0) {
      isConnectedCall = true;
      reconciledSeconds = Math.max(reconciledSeconds, durationSeconds);
    } else if (durationSeconds === 0 || !effectiveJoinedAt) {
      // Explicit 0 duration or astrologer never joined
      if (!effectiveJoinedAt) {
        reconciledSeconds = 0;
        isConnectedCall = false;
      }
    }

    const isIncludedMuhurat = consultation.billing_mode === 'MUHURAT_INCLUDED_CONSULTATION';

    // Cap reported duration strictly against actual billable elapsed wall-clock time (excluding pauses)
    const startTime = effectiveJoinedAt ? new Date(effectiveJoinedAt).getTime() : Date.now();
    const rawElapsedSinceJoin = Math.max(0, Math.floor((Date.now() - startTime) / 1000));
    const billableCap = Math.max(0, rawElapsedSinceJoin - totalPausedSeconds + 60); // 60s grace buffer
    const maxPossibleSeconds = Math.min(7200, billableCap);
    if (reconciledSeconds > maxPossibleSeconds) {
      reconciledSeconds = maxPossibleSeconds;
    }

    // Dedicated zero-charge settlement branch for complimentary 5-minute Muhurat consultations
    if (isIncludedMuhurat) {
      const includedLimit = Math.max(60, Number(consultation.included_duration_seconds || 300));
      const priorUsed = Number(consultation.consumed_duration_seconds || 0);
      const currentLegSeconds = effectiveJoinedAt
        ? Math.max(
            0,
            rawElapsedSinceJoin - totalPausedSeconds,
            durationSeconds !== undefined && durationSeconds > 0
              ? Math.min(durationSeconds, rawElapsedSinceJoin + 10)
              : 0
          )
        : 0;
      const totalUsed = effectiveJoinedAt
        ? Math.min(includedLimit, priorUsed + currentLegSeconds)
        : priorUsed;

      const billingRes = await queryPostgresSingle(
        'SELECT settle_consultation_billing_atomic($1, $2, 0.00, $3) AS id',
        [consultationId, totalUsed, idempotencyKey || null]
      );
      const billingRecord = await queryPostgresSingle(
        'SELECT * FROM consultation_billing WHERE id = $1',
        [billingRes.id]
      );

      await queryPostgres('UPDATE astrologer_profiles SET is_busy = false WHERE id = $1', [
        consultation.astrologer_id,
      ]);

      if (consultation.muhurat_order_id && totalUsed <= 0) {
        await queryPostgres(
          `UPDATE muhurat_orders
           SET consultation_status = 'READY',
               updated_at = NOW()
           WHERE id = $1`,
          [consultation.muhurat_order_id]
        ).catch(() => {});
      }

      const result: BillingResult = {
        billingId: billingRecord.id,
        consultationId,
        billedDurationSeconds: totalUsed,
        billedMinutes: Number((totalUsed / 60).toFixed(2)),
        grossAmount: 0,
        platformFee: 0,
        astrologerEarnings: 0,
        currency: 'INR',
        status: totalUsed >= includedLimit ? 'completed' : 'included_partial',
      };

      markConsultationEnded(consultationId);
      const io = getSocketServer();
      if (io) {
        const payload = {
          id: `sys_ended_${consultationId}`,
          _id: `sys_ended_${consultationId}`,
          consultationId,
          billingMode: 'MUHURAT_INCLUDED_CONSULTATION',
          muhuratOrderId: consultation.muhurat_order_id || null,
          status: 'ENDED',
          billedDurationSeconds: totalUsed,
          billedMinutes: result.billedMinutes,
          includedDurationSeconds: includedLimit,
          remainingIncludedSeconds: Math.max(0, includedLimit - totalUsed),
          grossAmount: 0,
          astrologerEarnings: 0,
          currency: 'INR',
        };
        const endRoomTargets = io
          .to(`consultation_${consultationId}`)
          .to(`user_${consultation.user_id}`)
          .to(`user_${consultation.astrologer_id}`);
        endRoomTargets.emit('consultation_ended', payload);
        const callEndPayload = {
          consultationId,
          endedBy: callerUserId,
          durationSeconds: totalUsed,
          billingMode: 'MUHURAT_INCLUDED_CONSULTATION',
          timestamp: new Date().toISOString(),
        };
        endRoomTargets.emit('call_end', callEndPayload);
        endRoomTargets.emit('call_ended', callEndPayload);
        io.emit('astrologer_status_changed', {
          astrologerId: consultation.astrologer_id,
          isBusy: false,
          activeConsultationType: null,
          waitingUsersCount: 0,
        });
      }

      return result;
    }

    // Zero-duration safety: if call was never connected and nothing was billed in ticks, charge is strictly ₹0.00
    const alreadyChargedAmount = Number(consultation.total_amount || 0);
    if ((!isConnectedCall || reconciledSeconds <= 0) && alreadyChargedAmount <= 0) {
      await queryPostgres(
        `UPDATE consultations
         SET state = 'ENDED', end_time = NOW(), total_duration_seconds = 0, duration_seconds = 0,
             total_amount = 0.00, platform_fee = 0.00, astrologer_earnings = 0.00, updated_at = NOW()
         WHERE id = $1`,
        [consultationId]
      );
      await queryPostgres(
        'UPDATE astrologer_profiles SET is_busy = false WHERE id = $1',
        [consultation.astrologer_id]
      );

      const zeroBillingResult: BillingResult = {
        billingId: `zero_${consultationId}`,
        consultationId,
        billedDurationSeconds: 0,
        billedMinutes: 0,
        grossAmount: 0.0,
        platformFee: 0.0,
        astrologerEarnings: 0.0,
        currency: 'INR',
        status: 'no_charge',
      };

      markConsultationEnded(consultationId);
      const io = getSocketServer();
      if (io) {
        const payload = {
          id: `sys_ended_${consultationId}`,
          _id: `sys_ended_${consultationId}`,
          consultationId,
          status: 'ENDED',
          billedDurationSeconds: 0,
          billedMinutes: 0,
          grossAmount: 0.0,
          astrologerEarnings: 0.0,
          currency: 'INR',
        };
        const endRoomTargets = io.to(`consultation_${consultationId}`)
          .to(`user_${consultation.user_id}`)
          .to(`user_${consultation.astrologer_id}`);
        endRoomTargets.emit('consultation_ended', payload);
        if (consultation.type === 'call' || consultation.type === 'video') {
          const callEndPayload = {
            consultationId,
            endedBy: callerUserId,
            durationSeconds: 0,
            timestamp: new Date().toISOString(),
          };
          endRoomTargets.emit('call_end', callEndPayload);
          endRoomTargets.emit('call_ended', callEndPayload);
        }

        io.emit('astrologer_status_changed', {
          astrologerId: consultation.astrologer_id,
          isBusy: false,
          activeConsultationType: null,
          waitingUsersCount: 0,
        });
      }

      return zeroBillingResult;
    }

    // Execute atomic PostgreSQL reconciled billing procedure (75% admin commission, 25% astrologer share)
    const billingRes = await queryPostgresSingle(
      'SELECT settle_consultation_billing_atomic($1, $2, 75.00, $3) AS id',
      [consultationId, reconciledSeconds, idempotencyKey || null]
    );

    const billingRecord = await queryPostgresSingle(
      'SELECT * FROM consultation_billing WHERE id = $1',
      [billingRes.id]
    );

    // Release astrologer busy status
    await queryPostgres(
      'UPDATE astrologer_profiles SET is_busy = false WHERE id = $1',
      [consultation.astrologer_id]
    );

    // Query customer updated wallet balance
    const updatedWallet = await queryPostgresSingle(
      'SELECT balance FROM wallets WHERE user_id = $1',
      [consultation.user_id]
    );

    const result: BillingResult = {
      billingId: billingRecord.id,
      consultationId,
      billedDurationSeconds: Number(billingRecord.billed_duration_seconds),
      billedMinutes: Number(billingRecord.billed_minutes),
      grossAmount: Number(billingRecord.gross_amount),
      platformFee: Number(billingRecord.platform_fee),
      astrologerEarnings: Number(billingRecord.astrologer_earnings),
      currency: billingRecord.currency || 'INR',
      status: billingRecord.status,
    };

    console.log(
      `[BILLING] Final settlement completed: consultationId=${consultationId}, totalDuration=${result.billedDurationSeconds}s, billedMinutes=${result.billedMinutes}, totalGross=₹${result.grossAmount}, astrologerNet=₹${result.astrologerEarnings}, walletRemaining=₹${updatedWallet?.balance}`
    );

    // Broadcast socket event for real-time app update
    markConsultationEnded(consultationId);
    const io = getSocketServer();
    if (io) {
      const payload = {
        id: `sys_ended_${consultationId}`,
        _id: `sys_ended_${consultationId}`,
        consultationId,
        status: 'ENDED',
        billedDurationSeconds: result.billedDurationSeconds,
        billedMinutes: result.billedMinutes,
        grossAmount: result.grossAmount,
        astrologerEarnings: result.astrologerEarnings,
        currency: result.currency,
      };
      const endRoomTargets = io.to(`consultation_${consultationId}`)
        .to(`user_${consultation.user_id}`)
        .to(`user_${consultation.astrologer_id}`);
      endRoomTargets.emit('consultation_ended', payload);
      if (consultation.type === 'call' || consultation.type === 'video') {
        const callEndPayload = {
          consultationId,
          endedBy: callerUserId,
          durationSeconds: result.billedDurationSeconds,
          timestamp: new Date().toISOString(),
        };
        endRoomTargets.emit('call_end', callEndPayload);
        endRoomTargets.emit('call_ended', callEndPayload);
      }

      io.emit('astrologer_status_changed', {
        astrologerId: consultation.astrologer_id,
        isBusy: false,
        activeConsultationType: null,
        waitingUsersCount: 0,
      });

      if (updatedWallet) {
        io.to(`user_${consultation.user_id}`).emit('wallet_updated', {
          balance: Number(updatedWallet.balance),
          currency: 'INR',
        });
      }
    }

    return result;
  }
}
