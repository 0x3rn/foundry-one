"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import type {
  NormalizedFile,
  NormalizedStorageBucket,
  StorageAnalyticsSummary,
  StorageCapabilities,
  StorageExposureSummary,
  StorageListQuery,
  StorageListResult,
  StorageObjectPreview,
  StorageSignedUrlResult,
} from "@foundry/providers-core";
import type { WorkspaceRole } from "@foundry/types";
import { formatBytes, formatCount } from "@/lib/control-center";
import { extractDownloadFilename, fetchStorageApi } from "@/lib/storage-api";
import { splitPrefixSegments, summarizeExposurePosture } from "@/lib/storage-management";

interface StorageMetricSnapshotView {
  readonly metricName: string;
  readonly value: number;
  readonly unit?: string;
  readonly capturedAt: string;
}

interface StorageOverviewPayload {
  readonly project: {
    readonly id: string;
    readonly name: string;
    readonly environment: string;
    readonly provider: string;
    readonly actorRole: WorkspaceRole;
  };
  readonly capabilities: StorageCapabilities;
  readonly buckets: readonly NormalizedStorageBucket[];
  readonly initialListing?: StorageListResult;
  readonly analytics?: StorageAnalyticsSummary;
  readonly exposure: StorageExposureSummary;
  readonly snapshots: readonly StorageMetricSnapshotView[];
}

interface ConfirmationChallengeView {
  readonly token: string;
  readonly expiresAt: string;
}

interface StorageManagerProps {
  readonly projectId: string;
  readonly projectName: string;
}

type StorageSurfaceTab = "explorer" | "exposure" | "analytics";

function canWriteStorage(role: WorkspaceRole | undefined): boolean {
  return role === "owner" || role === "admin" || role === "developer";
}

function canExecuteDestructiveStorage(role: WorkspaceRole | undefined): boolean {
  return role === "owner" || role === "admin";
}

function formatUtcTimestamp(iso: string | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${date.toISOString().replace("T", " ").slice(0, 19)} UTC`;
}

function severityBadgeClass(severity: "critical" | "high" | "medium" | "low"): string {
  if (severity === "critical") return "is-danger";
  if (severity === "high" || severity === "medium") return "is-warn";
  return "is-muted";
}

function postureBadgeClass(tone: "ok" | "warn" | "danger" | "muted"): string {
  if (tone === "ok") return "is-ok";
  if (tone === "warn") return "is-warn";
  if (tone === "danger") return "is-danger";
  return "is-muted";
}

function objectFullPath(item: NormalizedFile, currentPrefix: string): string {
  return item.path ?? (currentPrefix ? `${currentPrefix}${item.name}` : item.name);
}

export function StorageManager({ projectId, projectName }: StorageManagerProps) {
  const [activeTab, setActiveTab] = useState<StorageSurfaceTab>("explorer");
  const [overview, setOverview] = useState<StorageOverviewPayload>();
  const [buckets, setBuckets] = useState<readonly NormalizedStorageBucket[]>([]);
  const [selectedBucketId, setSelectedBucketId] = useState<string>("");
  const [prefix, setPrefix] = useState<string>("");
  const [searchInput, setSearchInput] = useState<string>("");
  const [appliedSearch, setAppliedSearch] = useState<string>("");
  const [sortBy, setSortBy] = useState<StorageListQuery["sortBy"]>("name");
  const [sortOrder, setSortOrder] = useState<"asc" | "desc">("asc");
  const [offset, setOffset] = useState<number>(0);
  const [listing, setListing] = useState<StorageListResult>();

  const [selectedObjectPath, setSelectedObjectPath] = useState<string | undefined>();
  const [preview, setPreview] = useState<StorageObjectPreview>();
  const [isLoadingPreview, setIsLoadingPreview] = useState(false);
  const [checkedPaths, setCheckedPaths] = useState<readonly string[]>([]);

  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshingObjects, setIsRefreshingObjects] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [actionNotice, setActionNotice] = useState<string>();
  const [actionError, setActionError] = useState<string>();

  const [isCreateBucketOpen, setIsCreateBucketOpen] = useState(false);
  const [newBucketId, setNewBucketId] = useState("");
  const [newBucketPublic, setNewBucketPublic] = useState(false);
  const [newBucketLimitMb, setNewBucketLimitMb] = useState("");
  const [newBucketMimeTypes, setNewBucketMimeTypes] = useState("");

  const [isEditBucketOpen, setIsEditBucketOpen] = useState(false);
  const [editBucketPublic, setEditBucketPublic] = useState(false);
  const [editBucketLimitMb, setEditBucketLimitMb] = useState("");
  const [editBucketMimeTypes, setEditBucketMimeTypes] = useState("");

  const [bucketDeleteChallenge, setBucketDeleteChallenge] = useState<{
    readonly bucket: string;
    readonly emptyFirst: boolean;
    readonly challenge: ConfirmationChallengeView;
    readonly typedBucket: string;
  }>();

  const [bulkDeleteChallenge, setBulkDeleteChallenge] = useState<{
    readonly bucket: string;
    readonly paths: readonly string[];
    readonly challenge: ConfirmationChallengeView;
    readonly typedConfirm: string;
  }>();

  const [isUploadOpen, setIsUploadOpen] = useState(false);
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadTargetPath, setUploadTargetPath] = useState("");
  const [uploadCacheControl, setUploadCacheControl] = useState("3600");
  const [uploadUpsert, setUploadUpsert] = useState(true);

  const [signedTtlSeconds, setSignedTtlSeconds] = useState<number>(300);
  const [signedResult, setSignedResult] = useState<StorageSignedUrlResult>();

  const [transferMode, setTransferMode] = useState<"move" | "copy">("move");
  const [destinationBucket, setDestinationBucket] = useState<string>("");
  const [destinationPath, setDestinationPath] = useState<string>("");

  const role = overview?.project.actorRole;
  const actorCanWrite = canWriteStorage(role);
  const actorCanDestroy = canExecuteDestructiveStorage(role);
  const capabilities = overview?.capabilities;
  const currentBucket = buckets.find((bucket) => bucket.id === selectedBucketId);
  const posture = summarizeExposurePosture(overview?.exposure);
  const limit = 100;

  const populateBucketEditForm = useCallback((bucket: NormalizedStorageBucket | undefined) => {
    if (!bucket) return;
    setEditBucketPublic(bucket.public);
    setEditBucketLimitMb(
      bucket.fileSizeLimitBytes
        ? String(Math.round((bucket.fileSizeLimitBytes / (1024 * 1024)) * 100) / 100)
        : "",
    );
    setEditBucketMimeTypes(bucket.allowedMimeTypes?.join(", ") ?? "");
  }, []);

  const loadOverview = useCallback(async () => {
    setIsLoading(true);
    setError(undefined);
    try {
      const result = await fetchStorageApi<StorageOverviewPayload>(
        `/api/projects/${encodeURIComponent(projectId)}/storage?resource=overview`,
      );
      setOverview(result.data);
      setBuckets(result.data.buckets);
      const firstBucket = result.data.buckets[0]?.id ?? "";
      setSelectedBucketId(firstBucket);
      setDestinationBucket(firstBucket);
      populateBucketEditForm(result.data.buckets[0]);
      setListing(result.data.initialListing);
      setPrefix("");
      setOffset(0);
      setSelectedObjectPath(undefined);
      setPreview(undefined);
      setCheckedPaths([]);
      setSignedResult(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load Storage Manager.");
    } finally {
      setIsLoading(false);
    }
  }, [populateBucketEditForm, projectId]);

  useEffect(() => {
    let active = true;
    fetchStorageApi<StorageOverviewPayload>(
      `/api/projects/${encodeURIComponent(projectId)}/storage?resource=overview`,
    )
      .then((result) => {
        if (!active) return;
        setOverview(result.data);
        setBuckets(result.data.buckets);
        const firstBucket = result.data.buckets[0]?.id ?? "";
        setSelectedBucketId(firstBucket);
        setDestinationBucket(firstBucket);
        populateBucketEditForm(result.data.buckets[0]);
        setListing(result.data.initialListing);
        setPrefix("");
        setOffset(0);
        setSelectedObjectPath(undefined);
        setPreview(undefined);
        setCheckedPaths([]);
        setError(undefined);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : "Could not load Storage Manager.");
      })
      .finally(() => {
        if (active) setIsLoading(false);
      });

    return () => {
      active = false;
    };
  }, [populateBucketEditForm, projectId]);

  const fetchObjectsListing = useCallback(
    async (
      targetBucket: string,
      targetPrefix: string,
      targetOffset: number,
      targetSearch = appliedSearch,
      targetSortBy = sortBy,
      targetSortOrder = sortOrder,
    ) => {
      if (!targetBucket) {
        setListing(undefined);
        return;
      }
      setIsRefreshingObjects(true);
      setActionError(undefined);
      try {
        const params = new URLSearchParams({
          resource: "objects",
          bucket: targetBucket,
          limit: String(limit),
          offset: String(targetOffset),
          sortBy: targetSortBy ?? "name",
          sortOrder: targetSortOrder,
        });
        if (targetPrefix) params.set("prefix", targetPrefix);
        if (targetSearch) params.set("search", targetSearch);
        const result = await fetchStorageApi<StorageListResult>(
          `/api/projects/${encodeURIComponent(projectId)}/storage?${params.toString()}`,
        );
        setListing(result.data);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : "Failed to list storage objects.");
      } finally {
        setIsRefreshingObjects(false);
      }
    },
    [appliedSearch, projectId, sortBy, sortOrder],
  );

  const loadObjectPreview = useCallback(
    async (bucket: string, path: string) => {
      setSelectedObjectPath(path);
      setDestinationBucket(bucket);
      setDestinationPath(path);
      setSignedResult(undefined);
      setIsLoadingPreview(true);
      setActionError(undefined);
      try {
        const params = new URLSearchParams({
          resource: "preview",
          bucket,
          path,
        });
        const result = await fetchStorageApi<StorageObjectPreview>(
          `/api/projects/${encodeURIComponent(projectId)}/storage?${params.toString()}`,
        );
        setPreview(result.data);
      } catch (err) {
        setPreview(undefined);
        setActionError(err instanceof Error ? err.message : "Could not load object preview.");
      } finally {
        setIsLoadingPreview(false);
      }
    },
    [projectId],
  );

  async function refreshAllAfterMutation(preferredBucket?: string, nextPrefix = prefix) {
    const overviewResult = await fetchStorageApi<StorageOverviewPayload>(
      `/api/projects/${encodeURIComponent(projectId)}/storage?resource=overview`,
    );
    setOverview(overviewResult.data);
    setBuckets(overviewResult.data.buckets);
    const resolvedBucket =
      preferredBucket && overviewResult.data.buckets.some((b) => b.id === preferredBucket)
        ? preferredBucket
        : (overviewResult.data.buckets[0]?.id ?? "");
    setSelectedBucketId(resolvedBucket);
    populateBucketEditForm(
      overviewResult.data.buckets.find((bucket) => bucket.id === resolvedBucket),
    );
    if (resolvedBucket) {
      await fetchObjectsListing(resolvedBucket, nextPrefix, 0);
    } else {
      setListing(undefined);
    }
  }

  function handleSelectBucket(bucketId: string) {
    setSelectedBucketId(bucketId);
    setDestinationBucket(bucketId);
    setPrefix("");
    setOffset(0);
    setSearchInput("");
    setAppliedSearch("");
    setSelectedObjectPath(undefined);
    setPreview(undefined);
    setCheckedPaths([]);
    setSignedResult(undefined);
    setBucketDeleteChallenge(undefined);
    setBulkDeleteChallenge(undefined);
    populateBucketEditForm(buckets.find((entry) => entry.id === bucketId));
    void fetchObjectsListing(bucketId, "", 0, "");
  }

  function handleNavigatePrefix(nextPrefix: string) {
    setPrefix(nextPrefix);
    setOffset(0);
    setSelectedObjectPath(undefined);
    setPreview(undefined);
    setCheckedPaths([]);
    void fetchObjectsListing(selectedBucketId, nextPrefix, 0);
  }

  function handleSearchSubmit(event: FormEvent) {
    event.preventDefault();
    const nextSearch = searchInput.trim();
    setAppliedSearch(nextSearch);
    setOffset(0);
    void fetchObjectsListing(selectedBucketId, prefix, 0, nextSearch);
  }

  async function handleCreateBucket(event: FormEvent) {
    event.preventDefault();
    if (!newBucketId.trim()) return;
    setIsBusy(true);
    setActionError(undefined);
    setActionNotice(undefined);
    try {
      const limitBytes = newBucketLimitMb.trim()
        ? Math.round(Number(newBucketLimitMb.trim()) * 1024 * 1024)
        : undefined;
      const mimeList = newBucketMimeTypes.trim()
        ? newBucketMimeTypes
            .split(",")
            .map((entry) => entry.trim())
            .filter(Boolean)
        : undefined;

      const created = await fetchStorageApi<NormalizedStorageBucket>(
        `/api/projects/${encodeURIComponent(projectId)}/storage`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            operation: "create-bucket",
            bucket: newBucketId.trim(),
            public: newBucketPublic,
            ...(limitBytes ? { fileSizeLimitBytes: limitBytes } : {}),
            ...(mimeList ? { allowedMimeTypes: mimeList } : {}),
          }),
        },
      );
      setIsCreateBucketOpen(false);
      setNewBucketId("");
      setNewBucketPublic(false);
      setNewBucketLimitMb("");
      setNewBucketMimeTypes("");
      setActionNotice(
        `Created ${created.data.public ? "public" : "private"} bucket "${created.data.name}".`,
      );
      await refreshAllAfterMutation(created.data.id, "");
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not create bucket.");
    } finally {
      setIsBusy(false);
    }
  }

  async function handleUpdateBucket(event: FormEvent) {
    event.preventDefault();
    if (!selectedBucketId) return;
    setIsBusy(true);
    setActionError(undefined);
    setActionNotice(undefined);
    try {
      const limitBytes = editBucketLimitMb.trim()
        ? Math.round(Number(editBucketLimitMb.trim()) * 1024 * 1024)
        : null;
      const mimeList = editBucketMimeTypes.trim()
        ? editBucketMimeTypes
            .split(",")
            .map((entry) => entry.trim())
            .filter(Boolean)
        : null;

      const updated = await fetchStorageApi<NormalizedStorageBucket>(
        `/api/projects/${encodeURIComponent(projectId)}/storage`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            operation: "update-bucket",
            bucket: selectedBucketId,
            public: editBucketPublic,
            fileSizeLimitBytes: limitBytes,
            allowedMimeTypes: mimeList,
          }),
        },
      );
      setIsEditBucketOpen(false);
      setActionNotice(
        `Updated bucket "${updated.data.name}" (${updated.data.public ? "public" : "private"}).`,
      );
      await refreshAllAfterMutation(selectedBucketId);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not update bucket.");
    } finally {
      setIsBusy(false);
    }
  }

  async function handlePrepareDeleteBucket(emptyFirst: boolean) {
    if (!selectedBucketId) return;
    setIsBusy(true);
    setActionError(undefined);
    try {
      const challenge = await fetchStorageApi<ConfirmationChallengeView>(
        `/api/projects/${encodeURIComponent(projectId)}/storage`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            operation: "prepare-delete-bucket",
            bucket: selectedBucketId,
            emptyFirst,
          }),
        },
      );
      setBucketDeleteChallenge({
        bucket: selectedBucketId,
        emptyFirst,
        challenge: challenge.data,
        typedBucket: "",
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not prepare bucket deletion.");
    } finally {
      setIsBusy(false);
    }
  }

  async function handleConfirmDeleteBucket(event: FormEvent) {
    event.preventDefault();
    if (!bucketDeleteChallenge) return;
    if (bucketDeleteChallenge.typedBucket.trim() !== bucketDeleteChallenge.bucket) {
      setActionError(`Type "${bucketDeleteChallenge.bucket}" exactly to confirm deletion.`);
      return;
    }
    setIsBusy(true);
    setActionError(undefined);
    setActionNotice(undefined);
    try {
      const result = await fetchStorageApi<{
        readonly deleted: boolean;
        readonly bucket: string;
        readonly removedObjects?: number;
      }>(`/api/projects/${encodeURIComponent(projectId)}/storage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operation: "delete-bucket",
          bucket: bucketDeleteChallenge.bucket,
          emptyFirst: bucketDeleteChallenge.emptyFirst,
          confirmationToken: bucketDeleteChallenge.challenge.token,
        }),
      });
      setBucketDeleteChallenge(undefined);
      setActionNotice(
        `Deleted bucket "${result.data.bucket}"${result.data.removedObjects ? ` (${result.data.removedObjects} objects removed)` : ""}.`,
      );
      await refreshAllAfterMutation(undefined, "");
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Bucket deletion failed.");
    } finally {
      setIsBusy(false);
    }
  }

  async function handleUploadObject(event: FormEvent) {
    event.preventDefault();
    if (!selectedBucketId || !uploadFile) return;
    setIsBusy(true);
    setActionError(undefined);
    setActionNotice(undefined);
    try {
      const targetPath = uploadTargetPath.trim() || `${prefix}${uploadFile.name}`;
      const formData = new FormData();
      formData.set("bucket", selectedBucketId);
      formData.set("path", targetPath);
      formData.set("upsert", String(uploadUpsert));
      if (uploadCacheControl.trim()) {
        formData.set("cacheControl", uploadCacheControl.trim());
      }
      formData.set("file", uploadFile);

      const uploaded = await fetchStorageApi<NormalizedFile>(
        `/api/projects/${encodeURIComponent(projectId)}/storage`,
        {
          method: "POST",
          body: formData,
        },
      );
      setIsUploadOpen(false);
      setUploadFile(null);
      setUploadTargetPath("");
      setActionNotice(
        `Uploaded "${uploaded.data.path ?? uploaded.data.name}" (${formatBytes(uploaded.data.sizeBytes)}).`,
      );
      await refreshAllAfterMutation(selectedBucketId, prefix);
      if (uploaded.data.path) {
        await loadObjectPreview(selectedBucketId, uploaded.data.path);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Object upload failed.");
    } finally {
      setIsBusy(false);
    }
  }

  async function handleDownloadObject(path: string) {
    if (!selectedBucketId) return;
    setIsBusy(true);
    setActionError(undefined);
    try {
      const params = new URLSearchParams({
        resource: "download",
        bucket: selectedBucketId,
        path,
      });
      const response = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/storage?${params.toString()}`,
      );
      if (!response.ok) {
        let message = `Download failed with HTTP ${response.status}.`;
        try {
          const payload = (await response.json()) as {
            readonly error?: { readonly message?: string };
          };
          if (payload.error?.message) message = payload.error.message;
        } catch {
          // Keep status message cleanly.
        }
        throw new Error(message);
      }
      const blob = await response.blob();
      const filename = extractDownloadFilename(response.headers.get("content-disposition"), path);
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5_000);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not download object.");
    } finally {
      setIsBusy(false);
    }
  }

  async function handleGenerateSignedUrl() {
    if (!selectedBucketId || !selectedObjectPath) return;
    setIsBusy(true);
    setActionError(undefined);
    try {
      const result = await fetchStorageApi<StorageSignedUrlResult>(
        `/api/projects/${encodeURIComponent(projectId)}/storage`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            operation: "signed-url",
            bucket: selectedBucketId,
            path: selectedObjectPath,
            expiresInSeconds: signedTtlSeconds,
          }),
        },
      );
      setSignedResult(result.data);
      setActionNotice(
        `Issued ${result.data.expiresInSeconds}s private signed URL for "${result.data.path}".`,
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not generate signed URL.");
    } finally {
      setIsBusy(false);
    }
  }

  async function handleMoveOrCopy(event: FormEvent) {
    event.preventDefault();
    if (!selectedBucketId || !selectedObjectPath || !destinationPath.trim()) return;
    setIsBusy(true);
    setActionError(undefined);
    setActionNotice(undefined);
    try {
      const operation = transferMode === "move" ? "move-object" : "copy-object";
      await fetchStorageApi(`/api/projects/${encodeURIComponent(projectId)}/storage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operation,
          sourceBucket: selectedBucketId,
          sourcePath: selectedObjectPath,
          destinationBucket: destinationBucket || selectedBucketId,
          destinationPath: destinationPath.trim(),
        }),
      });
      setActionNotice(
        `${transferMode === "move" ? "Moved" : "Copied"} "${selectedObjectPath}" to "${destinationBucket || selectedBucketId}/${destinationPath.trim()}".`,
      );
      if (transferMode === "move") {
        setSelectedObjectPath(undefined);
        setPreview(undefined);
      }
      await refreshAllAfterMutation(selectedBucketId, prefix);
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : `Could not ${transferMode} storage object.`,
      );
    } finally {
      setIsBusy(false);
    }
  }

  async function handleDeleteSingleObject(path: string) {
    if (!selectedBucketId) return;
    setIsBusy(true);
    setActionError(undefined);
    setActionNotice(undefined);
    try {
      await fetchStorageApi(`/api/projects/${encodeURIComponent(projectId)}/storage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operation: "delete-objects",
          bucket: selectedBucketId,
          paths: [path],
        }),
      });
      if (selectedObjectPath === path) {
        setSelectedObjectPath(undefined);
        setPreview(undefined);
      }
      setCheckedPaths((current) => current.filter((item) => item !== path));
      setActionNotice(`Deleted "${path}" from "${selectedBucketId}".`);
      await refreshAllAfterMutation(selectedBucketId, prefix);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not delete storage object.");
    } finally {
      setIsBusy(false);
    }
  }

  async function handlePrepareBulkDelete() {
    if (!selectedBucketId || checkedPaths.length === 0) return;
    if (checkedPaths.length === 1) {
      await handleDeleteSingleObject(checkedPaths[0] as string);
      return;
    }
    setIsBusy(true);
    setActionError(undefined);
    try {
      const challenge = await fetchStorageApi<ConfirmationChallengeView>(
        `/api/projects/${encodeURIComponent(projectId)}/storage`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            operation: "prepare-delete-objects",
            bucket: selectedBucketId,
            paths: checkedPaths,
          }),
        },
      );
      setBulkDeleteChallenge({
        bucket: selectedBucketId,
        paths: checkedPaths,
        challenge: challenge.data,
        typedConfirm: "",
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not prepare batch delete.");
    } finally {
      setIsBusy(false);
    }
  }

  async function handleConfirmBulkDelete(event: FormEvent) {
    event.preventDefault();
    if (!bulkDeleteChallenge) return;
    const expectedPhrase = `DELETE ${bulkDeleteChallenge.paths.length}`;
    if (bulkDeleteChallenge.typedConfirm.trim().toUpperCase() !== expectedPhrase) {
      setActionError(`Type "${expectedPhrase}" to execute batch deletion.`);
      return;
    }
    setIsBusy(true);
    setActionError(undefined);
    setActionNotice(undefined);
    try {
      const res = await fetchStorageApi<{ readonly deletedCount: number }>(
        `/api/projects/${encodeURIComponent(projectId)}/storage`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            operation: "delete-objects",
            bucket: bulkDeleteChallenge.bucket,
            paths: bulkDeleteChallenge.paths,
            confirmationToken: bulkDeleteChallenge.challenge.token,
          }),
        },
      );
      setBulkDeleteChallenge(undefined);
      setCheckedPaths([]);
      setSelectedObjectPath(undefined);
      setPreview(undefined);
      setActionNotice(
        `Deleted ${res.data.deletedCount} objects from "${bulkDeleteChallenge.bucket}".`,
      );
      await refreshAllAfterMutation(bulkDeleteChallenge.bucket, prefix);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Batch object deletion failed.");
    } finally {
      setIsBusy(false);
    }
  }

  if (isLoading) {
    return (
      <div className="foundry-database-empty foundry-database-empty-inset">
        Loading Supabase Storage buckets, objects, exposure checks, and usage telemetry for{" "}
        {projectName}...
      </div>
    );
  }

  if (error) {
    return (
      <div className="foundry-database-empty foundry-database-empty-inset">
        <p>{error}</p>
        <button type="button" className="foundry-button-secondary" onClick={loadOverview}>
          Retry storage load
        </button>
      </div>
    );
  }

  const breadcrumbs = splitPrefixSegments(prefix);
  const files = listing?.items ?? [];

  return (
    <div className="foundry-storage-manager">
      <div className="foundry-auth-header">
        <div>
          <p className="foundry-card-eyebrow">Storage Surface</p>
          <h3>Storage Manager</h3>
          <small className="foundry-auth-muted">
            {projectName} · Role: <strong>{role ?? "viewer"}</strong> · Source:{" "}
            <code>{overview?.analytics?.source ?? "storage_api"}</code>
          </small>
        </div>

        <div className="foundry-auth-tabs" role="tablist" aria-label="Storage management views">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "explorer"}
            className={`foundry-auth-tab ${activeTab === "explorer" ? "is-active" : ""}`}
            onClick={() => setActiveTab("explorer")}
          >
            Buckets &amp; Files ({buckets.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "exposure"}
            className={`foundry-auth-tab ${activeTab === "exposure" ? "is-active" : ""}`}
            onClick={() => setActiveTab("exposure")}
          >
            Exposure &amp; Permissions ({overview?.exposure.warnings.length ?? 0})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "analytics"}
            className={`foundry-auth-tab ${activeTab === "analytics" ? "is-active" : ""}`}
            onClick={() => setActiveTab("analytics")}
          >
            Usage &amp; Analytics
          </button>
          <span className={`foundry-auth-badge ${postureBadgeClass(posture.tone)}`}>
            {posture.headline}
          </span>
          <button
            type="button"
            className="foundry-auth-refresh-btn"
            onClick={loadOverview}
            disabled={isBusy}
          >
            Refresh
          </button>
        </div>
      </div>

      <p className="foundry-auth-boundary-note">
        Foundry executes bucket operations, authenticated downloads, previews, and short-lived{" "}
        <code>POST /storage/v1/object/sign</code> tokens through your workspace authorization and
        audit boundary. Private objects never receive permanent public URLs.
      </p>

      {actionNotice ? <p className="foundry-auth-notice">{actionNotice}</p> : null}
      {actionError ? (
        <p className="foundry-database-error" role="alert">
          {actionError}
        </p>
      ) : null}

      {activeTab === "explorer" ? (
        <div className="foundry-storage-explorer">
          <div className="foundry-storage-bucket-bar">
            <div className="foundry-storage-bucket-pills">
              {buckets.length === 0 ? (
                <span className="foundry-auth-muted">No storage buckets exist yet.</span>
              ) : (
                buckets.map((bucket) => (
                  <button
                    key={bucket.id}
                    type="button"
                    className={`foundry-storage-bucket-pill ${
                      bucket.id === selectedBucketId ? "is-active" : ""
                    }`}
                    onClick={() => handleSelectBucket(bucket.id)}
                  >
                    <strong>{bucket.name}</strong>
                    <span className={`foundry-auth-badge ${bucket.public ? "is-warn" : "is-ok"}`}>
                      {bucket.public ? "public" : "private"}
                    </span>
                    {bucket.totalBytes !== undefined ? (
                      <small>{formatBytes(bucket.totalBytes)}</small>
                    ) : null}
                  </button>
                ))
              )}
            </div>

            <div className="foundry-storage-bucket-actions">
              <button
                type="button"
                className="foundry-button-secondary"
                disabled={!actorCanWrite || !capabilities?.createBucket}
                title={
                  !actorCanWrite ? "Requires Owner, Admin, or Developer workspace role." : undefined
                }
                onClick={() => setIsCreateBucketOpen((open) => !open)}
              >
                {isCreateBucketOpen ? "Close bucket form" : "+ Create bucket"}
              </button>
              {currentBucket ? (
                <>
                  <button
                    type="button"
                    className="foundry-button-secondary"
                    disabled={!actorCanWrite || !capabilities?.updateBucket}
                    onClick={() => {
                      populateBucketEditForm(currentBucket);
                      setIsEditBucketOpen((open) => !open);
                    }}
                  >
                    {isEditBucketOpen ? "Close settings" : "Bucket settings"}
                  </button>
                  <button
                    type="button"
                    className="foundry-button-danger"
                    disabled={!actorCanDestroy || !capabilities?.deleteBucket || isBusy}
                    title={
                      !actorCanDestroy ? "Only Owners and Admins can delete buckets." : undefined
                    }
                    onClick={() => handlePrepareDeleteBucket(false)}
                  >
                    Delete bucket
                  </button>
                </>
              ) : null}
            </div>
          </div>

          {isCreateBucketOpen ? (
            <form className="foundry-auth-create-panel" onSubmit={handleCreateBucket}>
              <div className="foundry-auth-create-header">
                <strong>Create Storage Bucket</strong>
                <small>Buckets default to private so uploaded assets require signed access.</small>
              </div>
              <div className="foundry-auth-form-grid">
                <label>
                  <span>Bucket ID *</span>
                  <input
                    required
                    value={newBucketId}
                    onChange={(event) => setNewBucketId(event.target.value)}
                    placeholder="customer-documents"
                  />
                </label>
                <label>
                  <span>File size limit (MB, optional)</span>
                  <input
                    type="number"
                    min="1"
                    step="1"
                    value={newBucketLimitMb}
                    onChange={(event) => setNewBucketLimitMb(event.target.value)}
                    placeholder="25"
                  />
                </label>
                <label>
                  <span>Allowed MIME types (comma-separated, optional)</span>
                  <input
                    value={newBucketMimeTypes}
                    onChange={(event) => setNewBucketMimeTypes(event.target.value)}
                    placeholder="image/png, image/jpeg, application/pdf"
                  />
                </label>
                <label className="foundry-erd-checkbox">
                  <input
                    type="checkbox"
                    checked={newBucketPublic}
                    onChange={(event) => setNewBucketPublic(event.target.checked)}
                  />
                  <span>Public bucket (serves unauthenticated public URLs)</span>
                </label>
              </div>
              <div className="foundry-storage-form-actions">
                <button type="submit" className="foundry-button-primary" disabled={isBusy}>
                  {isBusy ? "Creating..." : "Create bucket"}
                </button>
              </div>
            </form>
          ) : null}

          {isEditBucketOpen && currentBucket ? (
            <form className="foundry-auth-create-panel" onSubmit={handleUpdateBucket}>
              <div className="foundry-auth-create-header">
                <strong>Update bucket &ldquo;{currentBucket.name}&rdquo;</strong>
                <small>Adjust visibility, max file size, and MIME restrictions.</small>
              </div>
              <div className="foundry-auth-form-grid">
                <label>
                  <span>File size limit (MB, blank clears)</span>
                  <input
                    type="number"
                    min="1"
                    step="1"
                    value={editBucketLimitMb}
                    onChange={(event) => setEditBucketLimitMb(event.target.value)}
                    placeholder="Unlimited"
                  />
                </label>
                <label>
                  <span>Allowed MIME types (blank allows any)</span>
                  <input
                    value={editBucketMimeTypes}
                    onChange={(event) => setEditBucketMimeTypes(event.target.value)}
                    placeholder="image/*, application/pdf"
                  />
                </label>
                <label className="foundry-erd-checkbox">
                  <input
                    type="checkbox"
                    checked={editBucketPublic}
                    onChange={(event) => setEditBucketPublic(event.target.checked)}
                  />
                  <span>Public read access enabled</span>
                </label>
              </div>
              <div className="foundry-storage-form-actions">
                <button type="submit" className="foundry-button-primary" disabled={isBusy}>
                  {isBusy ? "Saving..." : "Save bucket settings"}
                </button>
              </div>
            </form>
          ) : null}

          {bucketDeleteChallenge ? (
            <form className="foundry-storage-danger-box" onSubmit={handleConfirmDeleteBucket}>
              <div>
                <strong>
                  Confirm bucket deletion: &ldquo;{bucketDeleteChallenge.bucket}&rdquo;
                </strong>
                <p className="foundry-auth-muted">
                  Challenge expires {formatUtcTimestamp(bucketDeleteChallenge.challenge.expiresAt)}.{" "}
                  <label className="foundry-storage-inline-check">
                    <input
                      type="checkbox"
                      checked={bucketDeleteChallenge.emptyFirst}
                      onChange={(event) => handlePrepareDeleteBucket(event.target.checked)}
                    />
                    Empty all objects before deleting bucket
                  </label>
                </p>
              </div>
              <div className="foundry-storage-confirm-row">
                <input
                  value={bucketDeleteChallenge.typedBucket}
                  onChange={(event) =>
                    setBucketDeleteChallenge((prev) =>
                      prev ? { ...prev, typedBucket: event.target.value } : prev,
                    )
                  }
                  placeholder={`Type "${bucketDeleteChallenge.bucket}"`}
                />
                <button type="submit" className="foundry-button-danger" disabled={isBusy}>
                  Confirm delete bucket
                </button>
                <button
                  type="button"
                  className="foundry-button-secondary"
                  onClick={() => setBucketDeleteChallenge(undefined)}
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : null}

          {selectedBucketId ? (
            <>
              <div className="foundry-auth-toolbar">
                <div className="foundry-storage-breadcrumbs" aria-label="Folder breadcrumbs">
                  <button
                    type="button"
                    className={prefix === "" ? "is-active" : ""}
                    onClick={() => handleNavigatePrefix("")}
                  >
                    {selectedBucketId} /
                  </button>
                  {breadcrumbs.map((segment) => (
                    <button
                      key={segment.prefix}
                      type="button"
                      className={segment.prefix === prefix ? "is-active" : ""}
                      onClick={() => handleNavigatePrefix(segment.prefix)}
                    >
                      {segment.label} /
                    </button>
                  ))}
                </div>

                <div className="foundry-auth-filters">
                  <form className="foundry-auth-search-form" onSubmit={handleSearchSubmit}>
                    <input
                      type="search"
                      value={searchInput}
                      onChange={(event) => setSearchInput(event.target.value)}
                      placeholder="Filter prefix objects..."
                    />
                    <button type="submit" disabled={isRefreshingObjects}>
                      Filter
                    </button>
                  </form>
                  <label>
                    <span>Sort</span>
                    <select
                      value={`${sortBy}:${sortOrder}`}
                      onChange={(event) => {
                        const [nextSort, nextOrder] = event.target.value.split(":") as [
                          StorageListQuery["sortBy"],
                          "asc" | "desc",
                        ];
                        setSortBy(nextSort);
                        setSortOrder(nextOrder);
                        setOffset(0);
                        void fetchObjectsListing(
                          selectedBucketId,
                          prefix,
                          0,
                          appliedSearch,
                          nextSort,
                          nextOrder,
                        );
                      }}
                    >
                      <option value="name:asc">Name (A-Z)</option>
                      <option value="updated_at:desc">Recently updated</option>
                      <option value="size:desc">Largest size</option>
                      <option value="created_at:desc">Newest created</option>
                    </select>
                  </label>
                  <button
                    type="button"
                    className="foundry-button-primary"
                    disabled={!actorCanWrite || !capabilities?.uploadObject}
                    onClick={() => {
                      setUploadTargetPath(prefix);
                      setIsUploadOpen((open) => !open);
                    }}
                  >
                    {isUploadOpen ? "Close upload" : "+ Upload object"}
                  </button>
                </div>
              </div>

              {isUploadOpen ? (
                <form className="foundry-auth-create-panel" onSubmit={handleUploadObject}>
                  <div className="foundry-auth-create-header">
                    <strong>Upload object to &ldquo;{selectedBucketId}&rdquo;</strong>
                    <small>
                      Streams directly through Foundry&apos;s server API (max 25 MB per upload).
                    </small>
                  </div>
                  <div className="foundry-auth-form-grid">
                    <label>
                      <span>Select file *</span>
                      <input
                        type="file"
                        required
                        onChange={(event) => {
                          const file = event.target.files?.[0] ?? null;
                          setUploadFile(file);
                          if (file) {
                            setUploadTargetPath(`${prefix}${file.name}`);
                          }
                        }}
                      />
                    </label>
                    <label>
                      <span>Object key / path *</span>
                      <input
                        required
                        value={uploadTargetPath}
                        onChange={(event) => setUploadTargetPath(event.target.value)}
                        placeholder="folder/document.pdf"
                      />
                    </label>
                    <label>
                      <span>Cache-Control (seconds)</span>
                      <input
                        value={uploadCacheControl}
                        onChange={(event) => setUploadCacheControl(event.target.value)}
                        placeholder="3600"
                      />
                    </label>
                    <label className="foundry-erd-checkbox">
                      <input
                        type="checkbox"
                        checked={uploadUpsert}
                        onChange={(event) => setUploadUpsert(event.target.checked)}
                      />
                      <span>Overwrite if key already exists (upsert)</span>
                    </label>
                  </div>
                  <div className="foundry-storage-form-actions">
                    <button
                      type="submit"
                      className="foundry-button-primary"
                      disabled={isBusy || !uploadFile}
                    >
                      {isBusy ? "Uploading..." : "Upload object"}
                    </button>
                  </div>
                </form>
              ) : null}

              {checkedPaths.length > 0 ? (
                <div className="foundry-storage-selection-bar">
                  <span>
                    {checkedPaths.length} object{checkedPaths.length === 1 ? "" : "s"} selected
                  </span>
                  <div>
                    <button
                      type="button"
                      className="foundry-button-danger"
                      disabled={
                        isBusy || (checkedPaths.length > 1 ? !actorCanDestroy : !actorCanWrite)
                      }
                      title={
                        checkedPaths.length > 1 && !actorCanDestroy
                          ? "Bulk delete requires Owner or Admin confirmation."
                          : undefined
                      }
                      onClick={handlePrepareBulkDelete}
                    >
                      {checkedPaths.length > 1 ? "Batch delete selected" : "Delete selected"}
                    </button>
                    <button
                      type="button"
                      className="foundry-button-secondary"
                      onClick={() => setCheckedPaths([])}
                    >
                      Clear selection
                    </button>
                  </div>
                </div>
              ) : null}

              {bulkDeleteChallenge ? (
                <form className="foundry-storage-danger-box" onSubmit={handleConfirmBulkDelete}>
                  <div>
                    <strong>
                      Confirm batch delete of {bulkDeleteChallenge.paths.length} objects in &ldquo;
                      {bulkDeleteChallenge.bucket}&rdquo;
                    </strong>
                    <p className="foundry-auth-muted">
                      Type <code>DELETE {bulkDeleteChallenge.paths.length}</code> to authorize this
                      destructive batch action.
                    </p>
                  </div>
                  <div className="foundry-storage-confirm-row">
                    <input
                      value={bulkDeleteChallenge.typedConfirm}
                      onChange={(event) =>
                        setBulkDeleteChallenge((prev) =>
                          prev ? { ...prev, typedConfirm: event.target.value } : prev,
                        )
                      }
                      placeholder={`DELETE ${bulkDeleteChallenge.paths.length}`}
                    />
                    <button type="submit" className="foundry-button-danger" disabled={isBusy}>
                      Execute batch delete
                    </button>
                    <button
                      type="button"
                      className="foundry-button-secondary"
                      onClick={() => setBulkDeleteChallenge(undefined)}
                    >
                      Cancel
                    </button>
                  </div>
                </form>
              ) : null}

              <div className="foundry-storage-split">
                <div className="foundry-storage-table-panel">
                  <div className="foundry-table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th />
                          <th>Name</th>
                          <th>Type</th>
                          <th>Size</th>
                          <th>Updated</th>
                          <th />
                        </tr>
                      </thead>
                      <tbody>
                        {files.length === 0 ? (
                          <tr>
                            <td colSpan={6} className="foundry-auth-muted">
                              {isRefreshingObjects
                                ? "Loading folder contents..."
                                : "No folders or objects in this prefix."}
                            </td>
                          </tr>
                        ) : (
                          files.map((item) => {
                            const fullPath = objectFullPath(item, prefix);
                            const isSelected = selectedObjectPath === fullPath;
                            const isChecked = checkedPaths.includes(fullPath);
                            return (
                              <tr key={item.id} className={isSelected ? "is-selected" : ""}>
                                <td>
                                  {!item.isFolder ? (
                                    <input
                                      type="checkbox"
                                      aria-label={`Select ${item.name}`}
                                      checked={isChecked}
                                      onChange={(event) => {
                                        setCheckedPaths((prev) =>
                                          event.target.checked
                                            ? [...prev, fullPath]
                                            : prev.filter((p) => p !== fullPath),
                                        );
                                      }}
                                    />
                                  ) : null}
                                </td>
                                <td>
                                  {item.isFolder ? (
                                    <button
                                      type="button"
                                      className="foundry-project-row-button"
                                      onClick={() => handleNavigatePrefix(fullPath)}
                                    >
                                      [{item.name}/]
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      className="foundry-project-row-button"
                                      onClick={() =>
                                        void loadObjectPreview(selectedBucketId, fullPath)
                                      }
                                    >
                                      {item.name}
                                    </button>
                                  )}
                                </td>
                                <td>
                                  <code>
                                    {item.isFolder ? "folder" : (item.contentType ?? "object")}
                                  </code>
                                </td>
                                <td>{item.isFolder ? "—" : formatBytes(item.sizeBytes)}</td>
                                <td>{formatUtcTimestamp(item.updatedAt)}</td>
                                <td>
                                  {item.isFolder ? (
                                    <button
                                      type="button"
                                      className="foundry-button-secondary"
                                      onClick={() => handleNavigatePrefix(fullPath)}
                                    >
                                      Open
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      className="foundry-button-secondary"
                                      onClick={() =>
                                        void loadObjectPreview(selectedBucketId, fullPath)
                                      }
                                    >
                                      Inspect
                                    </button>
                                  )}
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                  <div className="foundry-pagination">
                    <span>
                      Offset {offset} · Showing {files.length} item{files.length === 1 ? "" : "s"}
                    </span>
                    <div>
                      <button
                        type="button"
                        disabled={offset === 0 || isRefreshingObjects}
                        onClick={() => {
                          const nextOffset = Math.max(0, offset - limit);
                          setOffset(nextOffset);
                          void fetchObjectsListing(selectedBucketId, prefix, nextOffset);
                        }}
                      >
                        ‹
                      </button>
                      <button
                        type="button"
                        disabled={!listing?.hasMore || isRefreshingObjects}
                        onClick={() => {
                          const nextOffset = offset + files.length;
                          setOffset(nextOffset);
                          void fetchObjectsListing(selectedBucketId, prefix, nextOffset);
                        }}
                      >
                        ›
                      </button>
                    </div>
                  </div>
                </div>

                <aside className="foundry-storage-inspector">
                  {!selectedObjectPath ? (
                    <div className="foundry-storage-inspector-empty">
                      <strong>Select an object to inspect</strong>
                      <p className="foundry-auth-muted">
                        Preview metadata or safe text/image contents, download through
                        Foundry&apos;s authenticated boundary, mint bounded temporary signed URLs,
                        or move/copy/delete.
                      </p>
                    </div>
                  ) : (
                    <div className="foundry-auth-detail-stack">
                      <div className="foundry-auth-detail-head">
                        <div>
                          <h4>{selectedObjectPath.split("/").pop()}</h4>
                          <code>
                            {selectedBucketId}/{selectedObjectPath}
                          </code>
                        </div>
                        <span
                          className={`foundry-auth-badge ${
                            preview?.visibility === "public" ? "is-warn" : "is-ok"
                          }`}
                        >
                          {preview?.visibility ?? (currentBucket?.public ? "public" : "private")}
                        </span>
                      </div>

                      {isLoadingPreview ? (
                        <p className="foundry-auth-muted">
                          Loading object preview &amp; headers...
                        </p>
                      ) : preview ? (
                        <>
                          <dl className="foundry-auth-facts">
                            <div>
                              <dt>MIME Type</dt>
                              <dd>{preview.contentType}</dd>
                            </div>
                            <div>
                              <dt>Size</dt>
                              <dd>{formatBytes(preview.sizeBytes)}</dd>
                            </div>
                            <div>
                              <dt>Cache-Control</dt>
                              <dd>{preview.cacheControl ?? "—"}</dd>
                            </div>
                            <div>
                              <dt>ETag</dt>
                              <dd>{preview.etag ?? "—"}</dd>
                            </div>
                            <div>
                              <dt>Updated</dt>
                              <dd>{formatUtcTimestamp(preview.updatedAt)}</dd>
                            </div>
                            <div>
                              <dt>Last Accessed</dt>
                              <dd>{formatUtcTimestamp(preview.lastAccessedAt)}</dd>
                            </div>
                          </dl>

                          <div className="foundry-auth-subcard">
                            <div className="foundry-auth-subcard-row">
                              <strong>Content Preview</strong>
                              <button
                                type="button"
                                className="foundry-button-secondary"
                                disabled={isBusy}
                                onClick={() => void handleDownloadObject(selectedObjectPath)}
                              >
                                Download via Foundry
                              </button>
                            </div>
                            {preview.mode === "image" && preview.dataBase64 ? (
                              /* eslint-disable-next-line @next/next/no-img-element */
                              <img
                                className="foundry-storage-image-preview"
                                src={`data:${preview.contentType};base64,${preview.dataBase64}`}
                                alt={selectedObjectPath}
                              />
                            ) : preview.mode === "json" || preview.mode === "text" ? (
                              <>
                                <pre className="foundry-storage-text-preview">
                                  {preview.textContent ?? ""}
                                </pre>
                                {preview.truncated ? (
                                  <small className="foundry-auth-muted">
                                    Preview truncated to protect browser memory. Download for full
                                    content.
                                  </small>
                                ) : null}
                              </>
                            ) : (
                              <p className="foundry-auth-muted">
                                {preview.reason ?? "Binary content preview disabled."}
                              </p>
                            )}
                          </div>
                        </>
                      ) : null}

                      <div className="foundry-auth-subcard">
                        <strong>Temporary Private Signed URL</strong>
                        <p className="foundry-auth-muted">
                          Private objects remain restricted; generated tokens expire automatically.
                        </p>
                        <div className="foundry-storage-inline-controls">
                          <select
                            aria-label="Signed URL TTL"
                            value={signedTtlSeconds}
                            onChange={(event) => setSignedTtlSeconds(Number(event.target.value))}
                          >
                            <option value={60}>60 seconds</option>
                            <option value={300}>5 minutes</option>
                            <option value={900}>15 minutes</option>
                            <option value={3600}>1 hour (max)</option>
                          </select>
                          <button
                            type="button"
                            className="foundry-button-secondary"
                            disabled={!actorCanWrite || isBusy}
                            title={
                              !actorCanWrite
                                ? "Signed link issuance requires Developer, Admin, or Owner role."
                                : undefined
                            }
                            onClick={handleGenerateSignedUrl}
                          >
                            Mint signed URL
                          </button>
                        </div>
                        {signedResult ? (
                          <div className="foundry-storage-signed-output">
                            <input
                              readOnly
                              aria-label="Generated signed URL"
                              value={signedResult.signedUrl}
                              onFocus={(event) => event.currentTarget.select()}
                            />
                            <small className="foundry-auth-muted">
                              Expires at {formatUtcTimestamp(signedResult.expiresAt)}
                            </small>
                          </div>
                        ) : null}
                      </div>

                      <form className="foundry-auth-subcard" onSubmit={handleMoveOrCopy}>
                        <div className="foundry-auth-subcard-row">
                          <strong>Rename / Move / Copy</strong>
                          <select
                            aria-label="Object transfer action"
                            value={transferMode}
                            onChange={(event) =>
                              setTransferMode(event.target.value as "move" | "copy")
                            }
                          >
                            <option value="move">Rename / Move</option>
                            <option value="copy">Copy</option>
                          </select>
                        </div>
                        <div className="foundry-storage-transfer-fields">
                          <label>
                            <span>Destination bucket</span>
                            <select
                              value={destinationBucket}
                              onChange={(event) => setDestinationBucket(event.target.value)}
                            >
                              {buckets.map((bucket) => (
                                <option key={bucket.id} value={bucket.id}>
                                  {bucket.name}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label>
                            <span>Destination path</span>
                            <input
                              required
                              value={destinationPath}
                              onChange={(event) => setDestinationPath(event.target.value)}
                            />
                          </label>
                        </div>
                        <div className="foundry-storage-subcard-actions">
                          <button
                            type="submit"
                            className="foundry-button-secondary"
                            disabled={!actorCanWrite || isBusy}
                          >
                            {transferMode === "move" ? "Move / Rename object" : "Copy object"}
                          </button>
                          <button
                            type="button"
                            className="foundry-button-danger"
                            disabled={!actorCanWrite || isBusy}
                            onClick={() => void handleDeleteSingleObject(selectedObjectPath)}
                          >
                            Delete object
                          </button>
                        </div>
                      </form>
                    </div>
                  )}
                </aside>
              </div>
            </>
          ) : null}
        </div>
      ) : null}

      {activeTab === "exposure" ? (
        <div className="foundry-storage-exposure">
          <div className="foundry-storage-kpi-row">
            <div className="foundry-storage-kpi-card">
              <span>Public Buckets</span>
              <strong>{overview?.exposure.publicBucketCount ?? 0}</strong>
            </div>
            <div className="foundry-storage-kpi-card">
              <span>Private Buckets</span>
              <strong>{overview?.exposure.privateBucketCount ?? 0}</strong>
            </div>
            <div className="foundry-storage-kpi-card">
              <span>storage.objects RLS</span>
              <strong>
                {overview?.exposure.rlsEnabledOnObjects === undefined
                  ? "DB URL needed"
                  : overview.exposure.rlsEnabledOnObjects
                    ? "Enabled"
                    : "DISABLED"}
              </strong>
            </div>
            <div className="foundry-storage-kpi-card">
              <span>storage.buckets RLS</span>
              <strong>
                {overview?.exposure.rlsEnabledOnBuckets === undefined
                  ? "DB URL needed"
                  : overview.exposure.rlsEnabledOnBuckets
                    ? "Enabled"
                    : "DISABLED"}
              </strong>
            </div>
          </div>

          {overview?.exposure.reason ? (
            <p className="foundry-auth-boundary-note">{overview.exposure.reason}</p>
          ) : null}

          <div className="foundry-storage-warnings-list">
            {overview?.exposure.warnings.length ? (
              overview.exposure.warnings.map((warning) => (
                <article key={warning.id} className="foundry-storage-warning-card">
                  <div className="foundry-auth-subcard-row">
                    <strong>{warning.title}</strong>
                    <span className={`foundry-auth-badge ${severityBadgeClass(warning.severity)}`}>
                      {warning.severity}
                    </span>
                  </div>
                  <p>{warning.detail}</p>
                  <small>
                    <strong>Recommended remediation:</strong> {warning.remediation}
                  </small>
                </article>
              ))
            ) : (
              <p className="foundry-auth-notice">
                No public bucket or permissive storage schema policy exposure warnings were
                detected.
              </p>
            )}
          </div>
        </div>
      ) : null}

      {activeTab === "analytics" ? (
        <div className="foundry-storage-analytics">
          <div className="foundry-storage-kpi-row">
            <div className="foundry-storage-kpi-card">
              <span>Total Storage Used</span>
              <strong>{formatBytes(overview?.analytics?.totalBytes)}</strong>
            </div>
            <div className="foundry-storage-kpi-card">
              <span>Total Objects</span>
              <strong>{formatCount(overview?.analytics?.totalObjects)}</strong>
            </div>
            <div className="foundry-storage-kpi-card">
              <span>Total Buckets</span>
              <strong>{formatCount(overview?.analytics?.totalBuckets)}</strong>
            </div>
            <div className="foundry-storage-kpi-card">
              <span>Telemetry Status</span>
              <strong>{overview?.analytics?.status ?? "unavailable"}</strong>
            </div>
          </div>

          {overview?.analytics?.reason ? (
            <p className="foundry-auth-boundary-note">{overview.analytics.reason}</p>
          ) : null}

          <div className="foundry-storage-analytics-grid">
            <section className="foundry-auth-subcard">
              <strong>Storage by Bucket</strong>
              {overview?.analytics?.largestBuckets.length ? (
                <ul className="foundry-auth-list">
                  {overview.analytics.largestBuckets.map((entry) => (
                    <li key={entry.bucket}>
                      <div>
                        <strong>{entry.bucket}</strong>{" "}
                        <span
                          className={`foundry-auth-badge ${entry.public ? "is-warn" : "is-ok"}`}
                        >
                          {entry.public ? "public" : "private"}
                        </span>
                        <div className="foundry-auth-muted">
                          {formatCount(entry.objectCount)} objects
                          {entry.largestObjectPath
                            ? ` · Top: ${entry.largestObjectPath} (${formatBytes(entry.largestObjectBytes)})`
                            : ""}
                        </div>
                      </div>
                      <code>{formatBytes(entry.totalBytes)}</code>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="foundry-auth-muted">No bucket usage recorded.</p>
              )}
            </section>

            <section className="foundry-auth-subcard">
              <strong>MIME Breakdown</strong>
              {overview?.analytics?.mimeBreakdown.length ? (
                <ul className="foundry-auth-list">
                  {overview.analytics.mimeBreakdown.map((entry) => (
                    <li key={entry.mimeType}>
                      <div>
                        <code>{entry.mimeType}</code>
                        <div className="foundry-auth-muted">
                          {formatCount(entry.objectCount)} object
                          {entry.objectCount === 1 ? "" : "s"}
                        </div>
                      </div>
                      <code>{formatBytes(entry.totalBytes)}</code>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="foundry-auth-muted">No object MIME metrics recorded.</p>
              )}
            </section>

            <section className="foundry-auth-subcard">
              <strong>Largest Files</strong>
              {overview?.analytics?.largestFiles.length ? (
                <ul className="foundry-auth-list">
                  {overview.analytics.largestFiles.map((file) => (
                    <li key={`${file.bucket}:${file.path ?? file.name}`}>
                      <div>
                        <button
                          type="button"
                          className="foundry-project-row-button"
                          onClick={() => {
                            setActiveTab("explorer");
                            setSelectedBucketId(file.bucket);
                            void loadObjectPreview(file.bucket, file.path ?? file.name);
                          }}
                        >
                          {file.bucket}/{file.path ?? file.name}
                        </button>
                        <div className="foundry-auth-muted">
                          {file.contentType ?? "application/octet-stream"}
                        </div>
                      </div>
                      <code>{formatBytes(file.sizeBytes)}</code>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="foundry-auth-muted">No files observed yet.</p>
              )}
            </section>

            <section className="foundry-auth-subcard">
              <strong>Orphan &amp; Stale Candidates</strong>
              {overview?.analytics?.orphanCandidates.length ? (
                <ul className="foundry-auth-list">
                  {overview.analytics.orphanCandidates.map((candidate) => (
                    <li key={`${candidate.bucket}:${candidate.path}:${candidate.reason}`}>
                      <div>
                        <strong>
                          {candidate.bucket}/{candidate.path}
                        </strong>
                        <div className="foundry-auth-muted">{candidate.detail}</div>
                      </div>
                      <span className="foundry-auth-badge is-warn">
                        {candidate.reason.replace(/_/g, " ")}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="foundry-auth-muted">
                  No zero-byte, temporary-prefix, or 30+ day unaccessed object candidates found.
                </p>
              )}
            </section>
          </div>

          <section className="foundry-auth-subcard">
            <strong>Usage History Snapshots</strong>
            {overview?.snapshots.length ? (
              <ul className="foundry-auth-list">
                {overview.snapshots.slice(0, 12).map((snapshot, index) => (
                  <li key={`${snapshot.metricName}:${snapshot.capturedAt}:${index}`}>
                    <div>
                      <code>{snapshot.metricName}</code>
                      <div className="foundry-auth-muted">
                        {formatUtcTimestamp(snapshot.capturedAt)}
                      </div>
                    </div>
                    <strong>
                      {snapshot.unit === "bytes"
                        ? formatBytes(snapshot.value)
                        : `${formatCount(snapshot.value)} ${snapshot.unit ?? ""}`}
                    </strong>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="foundry-auth-muted">No MetricSnapshot history captured yet.</p>
            )}
          </section>
        </div>
      ) : null}
    </div>
  );
}
