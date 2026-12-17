import { Button } from '@/components/ui/button'
import { storage } from '@/lib/storage'
import { TIMING, getVoteActionLabel } from '@music-together/shared'
import type { VoteState } from '@music-together/shared'
import { AbilityContext } from '@/providers/AbilityProvider'
import { Check, ShieldCheck, ShieldX, X } from 'lucide-react'
import { useCallback, useContext, useEffect, useState } from 'react'
import { motion, AnimatePresence } from 'motion/react'

interface VoteBannerProps {
  vote: VoteState
  onCastVote: (approve: boolean) => void
  onForceApprove?: () => void
  onForceReject?: () => void
  onDismiss?: () => void
}

export function VoteBanner({ vote, onCastVote, onForceApprove, onForceReject, onDismiss }: VoteBannerProps) {
  const [remainingMs, setRemainingMs] = useState(() => Math.max(0, vote.expiresAt - Date.now()))

  const myUserId = storage.getUserId()
  const hasVoted = myUserId in vote.votes
  const approveCount = Object.values(vote.votes).filter(Boolean).length
  const rejectCount = Object.values(vote.votes).filter((v) => !v).length
  const progressPercent = Math.max(0, (remainingMs / TIMING.VOTE_TIMEOUT_MS) * 100)
  const ability = useContext(AbilityContext)
  const canForce = ability?.can('manage', 'all') || ability?.can('play', 'Player')

  const handleForceApprove = useCallback(() => onForceApprove?.(), [onForceApprove])
  const handleForceReject = useCallback(() => onForceReject?.(), [onForceReject])

  useEffect(() => {
    const interval = setInterval(() => {
      const ms = Math.max(0, vote.expiresAt - Date.now())
      setRemainingMs(ms)
      if (ms <= 0) clearInterval(interval)
    }, 100)
    return () => clearInterval(interval)
  }, [vote.expiresAt])

  return (
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0, y: -8 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: -8 }}
        className="w-full rounded-xl bg-stage/10 px-4 py-3 backdrop-blur-md"
      >
        {/* Title */}
        <div className="mb-2 text-center text-sm font-medium text-stage/90">
          <span className="text-stage/60">{vote.initiatorNickname}</span> 发起投票：
          {getVoteActionLabel(vote.action, vote.payload)}
        </div>

        {/* Progress bar (time remaining) */}
        <div className="mb-2 h-1 w-full overflow-hidden rounded-full bg-stage/10">
          <div
            className="h-full rounded-full bg-stage/40 transition-[width] duration-100 ease-linear"
            style={{ width: `${progressPercent}%` }}
          />
        </div>

        {/* Votes count + buttons */}
        <div className="flex items-center justify-between">
          <div className="text-xs text-stage/60">
            {approveCount}/{vote.requiredVotes} 赞成
            {rejectCount > 0 && <span className="ml-2">{rejectCount} 反对</span>}
          </div>

          <div className="flex items-center gap-2">
            {!hasVoted ? (
              <>
                <Button
                  size="sm"
                  variant="ghost"
                  className="stage-vote-approve h-7 min-h-11 gap-1 px-3 text-xs sm:min-h-0"
                  onClick={() => onCastVote(true)}
                >
                  <Check className="h-3.5 w-3.5" />
                  赞成
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="stage-vote-reject h-7 min-h-11 gap-1 px-3 text-xs sm:min-h-0"
                  onClick={() => onCastVote(false)}
                >
                  <X className="h-3.5 w-3.5" />
                  反对
                </Button>
              </>
            ) : (
              <span className="text-xs text-stage/40">已投票</span>
            )}

            {/* 强制按钮：owner/admin 始终可见（无论是否已投票） */}
            {canForce && (
              <>
                <div className="mx-1 h-4 w-px bg-stage/10" />
                <Button
                  size="sm"
                  variant="ghost"
                  className="stage-vote-approve-strong h-7 min-h-11 gap-1 px-2 text-xs sm:min-h-0"
                  onClick={handleForceApprove}
                >
                  <ShieldCheck className="h-3.5 w-3.5" />
                  强制通过
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="stage-vote-reject-strong h-7 min-h-11 gap-1 px-2 text-xs sm:min-h-0"
                  onClick={handleForceReject}
                >
                  <ShieldX className="h-3.5 w-3.5" />
                  强制否决
                </Button>
              </>
            )}

            {/* 关闭按钮：所有人可见 */}
            {onDismiss && (
              <Button
                size="sm"
                variant="ghost"
                className="h-7 w-7 p-0 text-stage/40 hover:bg-stage/10 hover:text-stage/80"
                onClick={onDismiss}
                aria-label="关闭投票横幅"
              >
                <X className="h-3.5 w-3.5" />
              </Button>
            )}
          </div>
        </div>
      </motion.div>
    </AnimatePresence>
  )
}
