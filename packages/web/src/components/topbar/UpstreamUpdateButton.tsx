import { useEffect, useRef, useState } from "react";
import { ArrowUpCircle, Check, Copy, ExternalLink, X } from "lucide-react";
import { Button } from "@botiverse/raft-ui";
import api from "../../api/client";
import { useServerStore } from "../../store/serverStore";
import { TopBarUpdateButton } from "./TopBarUpdateButton";

interface UpstreamUpdateStatus {
  enabled: boolean;
  repo: string;
  currentVersion: string;
  currentTag: string | null;
  latestTag: string | null;
  latestVersion: string | null;
  hasUpdate: boolean;
  releaseUrl: string | null;
  publishedAt: string | null;
  checkedAt: string;
  error?: string;
}

const DISMISSED_STORAGE_KEY = "raft_dismissed_upstream_tag";
const POLL_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours

function readDismissedTag(): string | null {
  try {
    return window.localStorage.getItem(DISMISSED_STORAGE_KEY);
  } catch {
    return null;
  }
}

function saveDismissedTag(tag: string): void {
  try {
    window.localStorage.setItem(DISMISSED_STORAGE_KEY, tag);
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

/**
 * Self-hosted upstream release notice in the top bar.
 * Shown only to server owners/admins when `GET /api/system/upstream-update`
 * detects a newer release/tag in the configured upstream repository.
 * Renders nothing when already up to date, disabled, or dismissed for this tag.
 */
export function UpstreamUpdateButton() {
  const role = useServerStore((s) => s.current?.role);
  const canManage = role === "owner" || role === "admin";

  const [status, setStatus] = useState<UpstreamUpdateStatus | null>(null);
  const [dismissedTag, setDismissedTag] = useState<string | null>(() => readDismissedTag());
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!canManage) return;
    let cancelled = false;

    const check = async () => {
      try {
        const res = await api.get<UpstreamUpdateStatus>("/system/upstream-update");
        if (!cancelled && res.data) {
          setStatus(res.data);
        }
      } catch {
        // Silent failure: upstream check must never disrupt chat.
      }
    };

    void check();
    const timer = window.setInterval(() => {
      void check();
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [canManage]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (!canManage || !status?.enabled || !status.hasUpdate || !status.latestTag) {
    return null;
  }
  if (dismissedTag === status.latestTag) {
    return null;
  }

  const latestLabel = status.latestVersion ? `v${status.latestVersion}` : status.latestTag;
  const upgradePrompt = `上游 ${status.repo} 已发布新版本 ${status.latestTag}（当前运行 v${status.currentVersion}），请帮我同步 fork 到上游最新代码，并重新构建部署自建服务器。`;

  const handleCopyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(upgradePrompt);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Ignore clipboard failure.
    }
  };

  const handleDismiss = () => {
    if (status.latestTag) {
      saveDismissedTag(status.latestTag);
      setDismissedTag(status.latestTag);
    }
    setOpen(false);
  };

  return (
    <div ref={containerRef} className="relative inline-flex shrink-0">
      <TopBarUpdateButton
        label={`Upstream update available: ${status.latestTag}`}
        tooltip={`上游有新版本 ${status.latestTag}（当前 v${status.currentVersion}）`}
        onClick={() => setOpen((v) => !v)}
        testId="upstream-update-button"
        dotTestId="upstream-update-attention-dot"
      >
        <span className="inline-flex items-center gap-1.5 text-xs font-medium">
          <ArrowUpCircle className="size-3.5 shrink-0" aria-hidden />
          <span>{latestLabel}</span>
        </span>
      </TopBarUpdateButton>

      {open ? (
        <div
          role="dialog"
          aria-label="Upstream update available"
          className="absolute right-0 top-full z-50 mt-2 w-80 rounded-lg border border-border bg-popover p-3.5 text-popover-foreground shadow-lg"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="text-sm font-semibold">上游有新版本可用</div>
              <div className="mt-0.5 text-xs text-muted-foreground">
                {status.repo}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
              aria-label="Close"
            >
              <X className="size-3.5" />
            </button>
          </div>

          <div className="mt-2.5 rounded-md bg-muted/60 px-2.5 py-2 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-muted-foreground">当前版本</span>
              <span className="font-mono">v{status.currentVersion}</span>
            </div>
            <div className="mt-1 flex items-center justify-between">
              <span className="text-muted-foreground">上游最新</span>
              <span className="font-mono font-medium">{status.latestTag}</span>
            </div>
          </div>

          <div className="mt-3 flex flex-col gap-1.5">
            <Button
              variant="primary"
              size="sm"
              className="w-full justify-center gap-1.5"
              onClick={() => void handleCopyPrompt()}
            >
              {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              <span>{copied ? "已复制给 Agent 的升级指令" : "复制升级指令发给 Agent"}</span>
            </Button>

            <div className="flex items-center gap-1.5">
              {status.releaseUrl ? (
                <a
                  href={status.releaseUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex h-8 flex-1 items-center justify-center gap-1 rounded-md border border-border px-2.5 text-xs font-medium hover:bg-muted"
                >
                  <ExternalLink className="size-3.5" />
                  <span>查看更新</span>
                </a>
              ) : null}
              <Button
                variant="outline"
                size="sm"
                className="flex-1 justify-center text-xs"
                onClick={handleDismiss}
              >
                忽略此版本
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
