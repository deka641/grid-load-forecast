import { isApiError, isNoData } from '../api/client'
import { useEffect, useRef } from 'react'
import type { ReactNode } from 'react'

import { useSharedNotice } from '../api/failures'
import { KeyFigures } from './KeyFigures'
import { NO_DATA, describeError } from './messages'

type Reserve = 'forecast' | 'backtest' | 'context'

function Block({ kind }: { kind: string }) {
  return <span className={`skeleton-block skeleton-${kind}`} />
}

/**
 * The place of the forecast headline and its key figures while the forecast loads, in the
 * slot and with the classes of the real ones, so nothing below moves when they arrive.
 * `actual`: the day has ended, so the line with its actual peak is held as well.
 */
export function HeroSkeleton({ actual = false }: { actual?: boolean }) {
  const headline = (
    <p className="headline">
      <span className="headline-lead">
        <Block kind="lead" />
      </span>
      <span className="headline-figure">
        <Block kind="figure" />
      </span>
    </p>
  )
  return (
    <div className="forecast-hero skeleton-hero" aria-hidden="true">
      {actual ? (
        <div className="hero-peak">
          {headline}
          <p className="headline-actual">
            <Block kind="actual" />
          </p>
        </div>
      ) : (
        headline
      )}
      <KeyFigures backtest={null} />
    </div>
  )
}

/**
 * The hero slot of a forecast that could not be loaded: an invisible copy of the hero holds
 * its height, so the controls and the chart frame below stay where they were while loading,
 * and the shared notice, if any, takes the place of the headline.
 */
export function HeldHero({ children, actual = false }: { children?: ReactNode; actual?: boolean }) {
  return (
    <div className="held-hero">
      <HeroSkeleton actual={actual} />
      {children}
    </div>
  )
}

/** The place of the day selector row while the list of days loads. */
export function ControlsSkeleton() {
  return <Block kind="controls" />
}

/** The heading of a section while the status loads, with the height of the real one. */
function HeadingSkeleton({ reserve }: { reserve: Reserve }) {
  return (
    <span className={`skeleton-heading skeleton-heading-${reserve}`}>
      <Block kind="title" />
    </span>
  )
}

/** Quiet blocks in the place and about the size of what a section shows once loaded. */
function Skeleton({ reserve }: { reserve: Reserve }) {
  return (
    <div className={`skeleton skeleton-for-${reserve}`} aria-hidden="true">
      {reserve === 'forecast' ? (
        <>
          <Block kind="legend" />
          <Block kind="chart skeleton-chart-forecast" />
          <Block kind="day-errors" />
        </>
      ) : null}
      {reserve === 'backtest' ? (
        <>
          <span className="skeleton-grid">
            <span className="skeleton-column">
              <Block kind="line" />
              <Block kind="line skeleton-line-short" />
              <Block kind="table" />
              <Block kind="spread" />
            </span>
            <Block kind="chart skeleton-chart-small" />
          </span>
        </>
      ) : null}
      {reserve === 'context' ? (
        <>
          <Block kind="line" />
          <Block kind="legend" />
          <Block kind="chart skeleton-chart-mix" />
          <Block kind="legend" />
          <Block kind="chart skeleton-chart-price" />
        </>
      ) : null}
    </div>
  )
}

/**
 * `reserve` keeps about the final height of a section's content free while it loads, with
 * quiet blocks in the final layout, so the page does not jump when the charts arrive. The
 * notice floats over the blocks and takes no space of its own.
 * `page` does the same for all three sections while the status loads, in the geometry they
 * have while their own data loads.
 */
export function Loading({ what, reserve }: { what: string; reserve?: Reserve | 'page' }) {
  const notice = (
    <p className="notice notice-loading" role="status">
      Loading {what}
    </p>
  )
  if (reserve === undefined) {
    return notice
  }
  if (reserve === 'page') {
    return (
      <div className="loading-page">
        <div className="skeleton-section">
          <HeadingSkeleton reserve="forecast" />
          <HeroSkeleton />
          <div className="forecast-controls">
            <ControlsSkeleton />
          </div>
          <div className="loading-forecast">
            {notice}
            <Skeleton reserve="forecast" />
          </div>
        </div>
        {(['backtest', 'context'] as const).map((section) => (
          <div key={section} className="skeleton-section" aria-hidden="true">
            <HeadingSkeleton reserve={section} />
            {/* The context section shows its introduction while its own data loads. */}
            {section === 'context' ? (
              <span className="skeleton-prose">
                <Block kind="line" />
                <Block kind="line skeleton-line-short" />
              </span>
            ) : null}
            <div className={`loading-${section}`}>
              <Skeleton reserve={section} />
            </div>
          </div>
        ))}
      </div>
    )
  }
  return (
    <div className={`loading-${reserve}`}>
      {notice}
      <Skeleton reserve={reserve} />
    </div>
  )
}

export function Info({ children }: { children: string }) {
  return <p className="notice">{children}</p>
}

/**
 * A failure with its Retry. Once Retry was used, whenever the notice goes away while focus
 * would fall back to the start of the page, focus moves to the heading of the section the
 * notice was in: when the retry brings the data, and also when a failed retry replaces this
 * notice with another one.
 */
export function ErrorNotice({ message, onRetry }: { message: string; onRetry: () => void }) {
  const retried = useRef<HTMLElement | null>(null)
  useEffect(() => {
    return () => {
      const heading = retried.current
      const lost = document.activeElement === null || document.activeElement === document.body
      if (heading?.isConnected === true && lost) {
        heading.tabIndex = -1
        heading.focus()
      }
    }
  }, [])
  return (
    <div className="notice notice-error" role="alert">
      <p>{message}</p>
      <button
        type="button"
        className="button"
        onClick={(event) => {
          retried.current = event.currentTarget.closest('section')?.querySelector('h2') ?? null
          onRetry()
        }}
      >
        Retry
      </button>
    </div>
  )
}

/** The shared notice of a failure behind several sections. */
export function SharedNotice() {
  const shared = useSharedNotice()
  return shared ? <ErrorNotice message={shared.message} onRetry={shared.retry} /> : null
}

/**
 * Shared handling of a failed query: the first-start 503 and the given 404 text are data
 * states. A failure that the page already reports once for several sections shows one quiet
 * line that points to that notice, so the section does not end at its title; the section
 * that hosts the notice shows the notice itself.
 * With `reserve`, a failure keeps the frames and the height the section had while it loaded,
 * with the message over them, so nothing below moves when the failure replaces Loading.
 */
export function QueryProblem({
  what,
  error,
  notFound,
  onRetry,
  reserve,
}: {
  what: string
  error: unknown
  notFound?: string
  onRetry: () => void
  reserve?: Reserve
}) {
  const shared = useSharedNotice()
  if (isNoData(error)) {
    return <Info>{NO_DATA}</Info>
  }
  if (notFound !== undefined && isApiError(error, 404)) {
    return <Info>{notFound}</Info>
  }
  const reason = describeError(error)
  let problem
  if (shared !== null && reason === shared.reason) {
    problem =
      // The forecast section shows the notice in the place of its headline, above this line.
      shared.host === reserve && reserve !== 'forecast' ? (
        <ErrorNotice message={shared.message} onRetry={shared.retry} />
      ) : (
        <p className="note shared-failure">Could not load {what}; see the notice above.</p>
      )
  } else {
    problem = <ErrorNotice message={`Could not load ${what}: ${reason}.`} onRetry={onRetry} />
  }
  if (reserve === undefined) {
    return problem
  }
  return (
    <div className={`loading-${reserve} held`}>
      {problem}
      <Skeleton reserve={reserve} />
    </div>
  )
}
