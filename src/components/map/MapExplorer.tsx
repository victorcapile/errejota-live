"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  Building2,
  Camera as CameraIcon,
  ChevronLeft,
  ChevronRight,
  CloudRain,
  LocateFixed,
  Menu,
  Search,
  ShieldCheck,
  X,
} from "lucide-react";
import { CameraDossierPanel } from "@/components/map/CameraDossierPanel";
import { RainConditionCard } from "@/components/map/RainConditionCard";
import { SafetyFacilityCard } from "@/components/map/SafetyFacilityCard";
import { SafetyFacilityListPanel } from "@/components/map/SafetyFacilityListPanel";
import { WelcomeTour } from "@/components/onboarding/WelcomeTour";
import {
  REGION_VALUES,
  REGION_COLORS,
  type RegionSlug,
  type SafetyFacilityKind,
} from "@/lib/constants";
import type { CriticalModeView } from "@/lib/critical-mode";
import { fetchCriticalMode } from "@/lib/critical-mode-client";
import { assessFloodRisk, type AssessedFloodRiskLevel } from "@/lib/flood-risk";
import { fetchJsonWithRetry } from "@/lib/fetch-client";
import { normalizeText } from "@/lib/text";
import type { SafetyFacility } from "@/lib/safety";
import { useTheme } from "@/components/theme/ThemeProvider";
import { ThemeToggle } from "@/components/theme/ThemeToggle";
import type {
  Camera,
  MapMeta,
  NeighborhoodCondition,
  RainStationLatest,
} from "@/lib/types";

/** Rebusca chuva/condições enquanto a aba estiver visível. */
const REFRESH_INTERVAL_MS = 5 * 60 * 1000;

const MapCanvas = dynamic(
  () => import("./MapCanvas").then((module) => module.MapCanvas),
  {
    ssr: false,
    loading: () => <MapPlaceholder />,
  },
);

type Props = {
  meta: MapMeta;
};

type StatusFilter = "all" | "online" | "offline";

function isStatusFilter(value: string | null): value is StatusFilter {
  return value === "online" || value === "offline";
}

function MapPlaceholder() {
  return (
    <div className="paper-grid grid size-full place-items-center bg-brand/5">
      <div className="flex items-center gap-2 rounded-full border border-line bg-card px-4 py-2 text-xs font-medium text-muted shadow-sm">
        <span className="size-2 animate-pulse rounded-full bg-brand" aria-hidden />
        Carregando mapa…
      </div>
    </div>
  );
}
function isRegionSlug(value: string | null): value is RegionSlug {
  return value !== null && (REGION_VALUES as readonly string[]).includes(value);
}

function subscribeToDesktopBreakpoint(onChange: () => void) {
  const mediaQuery = window.matchMedia("(min-width: 1024px)");
  mediaQuery.addEventListener("change", onChange);
  return () => mediaQuery.removeEventListener("change", onChange);
}

function getDesktopBreakpointSnapshot() {
  return window.matchMedia("(min-width: 1024px)").matches;
}

function Chip({
  active,
  onClick,
  children,
  count,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
  count?: number;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 font-sans text-[11px] font-medium transition-colors ${
        active
          ? "border-foreground bg-foreground text-background"
          : "border-line bg-transparent text-muted hover:border-foreground/40 hover:text-foreground"
      }`}
    >
      {children}
      {typeof count === "number" ? (
        <span className={active ? "text-background opacity-70" : "text-[9px] opacity-70"}>
          {count}
        </span>
      ) : null}
    </button>
  );
}

export function MapExplorer({
  meta,
}: Props) {
  const searchParams = useSearchParams();
  const { theme } = useTheme();

  const initialRegion = searchParams.get("region");
  const initialNeighborhood = searchParams.get("neighborhood");
  const initialCameraId = searchParams.get("camera") ?? "";

  const [region, setRegion] = useState<RegionSlug | "">(
    isRegionSlug(initialRegion) ? initialRegion : "",
  );
  const [neighborhood, setNeighborhood] = useState<string>(
    initialNeighborhood && meta.neighborhoods.some((n) => n.slug === initialNeighborhood)
      ? initialNeighborhood
      : "",
  );
  const [query, setQuery] = useState(searchParams.get("q") ?? "");
  const [selectedCameraId, setSelectedCameraId] = useState(initialCameraId);
  const initialStatus = searchParams.get("status");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(
    isStatusFilter(initialStatus) ? initialStatus : "all",
  );
  const [showCameras, setShowCameras] = useState(true);
  const [showRain, setShowRain] = useState(false);
  const [show3d, setShow3d] = useState(false);
  const [criticalMode, setCriticalMode] = useState<CriticalModeView | null>(
    null,
  );
  const [showSafety, setShowSafety] = useState(false);
  const [safetyFacilities, setSafetyFacilities] = useState<SafetyFacility[]>(
    [],
  );
  const [safetyStatus, setSafetyStatus] = useState<
    "idle" | "loading" | "ready" | "error"
  >("idle");
  const [safetyReload, setSafetyReload] = useState(0);
  const [safetyKind, setSafetyKind] = useState<SafetyFacilityKind | "all">(
    "all",
  );
  const [selectedSafetyId, setSelectedSafetyId] = useState<string | null>(
    null,
  );
  const [safetyFocusRequest, setSafetyFocusRequest] = useState<{
    latitude: number;
    longitude: number;
    key: number;
  } | null>(null);
  const criticalActiveRef = useRef(false);
  const criticalPrevRef = useRef<{
    showCameras: boolean;
    showRain: boolean;
    showSafety: boolean;
  } | null>(null);
  const safetyPrevCamerasRef = useRef(true);
  const safetyCamerasTouchedRef = useRef(false);
  const advancedMode = Boolean(criticalMode?.active);
  const refreshInterval = advancedMode ? 60_000 : REFRESH_INTERVAL_MS;
  const [rainStations, setRainStations] = useState<RainStationLatest[]>([]);
  const [conditions, setConditions] = useState<NeighborhoodCondition[]>([]);
  const [conditionsStatus, setConditionsStatus] = useState<
    "loading" | "ready" | "error"
  >("loading");
  const [hoveredCamera, setHoveredCamera] = useState<Camera | null>(null);
  const isDesktop = useSyncExternalStore(
    subscribeToDesktopBreakpoint,
    getDesktopBreakpointSnapshot,
    () => false,
  );
  const [sidebarOpenPreference, setSidebarOpenPreference] = useState<boolean | null>(null);
  const mounted = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false,
  );
  const sidebarOpen = mounted ? (sidebarOpenPreference ?? isDesktop) : false;

  const [locateRequest, setLocateRequest] = useState(0);
  const [cameras, setCameras] = useState<Camera[]>([]);
  const [camerasLoading, setCamerasLoading] = useState(true);
  const [camerasError, setCamerasError] = useState(false);
  const [camerasReload, setCamerasReload] = useState(0);
  const [dismissedDossierNeighborhood, setDismissedDossierNeighborhood] =
    useState<string | null>(null);
  const [searchBounds, setSearchBounds] = useState<{
    points: [number, number][];
    key: number;
  } | null>(null);
  const [resetViewRequest, setResetViewRequest] = useState(0);
  const selectedNeighborhood = meta.neighborhoods.find(
    (candidate) => candidate.slug === neighborhood,
  );
  const dossierNeighborhood =
    selectedNeighborhood ??
    meta.neighborhoods.find(
      (item) => item.slug === dismissedDossierNeighborhood,
    ) ??
    null;
  const dossierOpen = Boolean(
    selectedNeighborhood && dismissedDossierNeighborhood !== neighborhood,
  );

  useEffect(() => {
    const params = new URLSearchParams();
    if (region) params.set("region", region);
    if (neighborhood) params.set("neighborhood", neighborhood);
    if (query.trim()) params.set("q", query.trim());
    if (statusFilter !== "all") params.set("status", statusFilter);
    if (selectedCameraId) params.set("camera", selectedCameraId);

    const search = params.toString();
    window.history.replaceState(null, "", search ? `/?${search}` : "/");
  }, [region, neighborhood, query, statusFilter, selectedCameraId]);

  useEffect(() => {
    const controller = new AbortController();

    fetchJsonWithRetry<{ items?: Camera[] }>("/api/cameras", {
      signal: controller.signal,
      retries: 3,
      timeoutMs: 15_000,
      init: { cache: "no-store" },
    })
      .then((payload) => {
        if (controller.signal.aborted) {
          return;
        }
        setCameras(payload.items ?? []);
        setCamerasError(false);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) {
          return;
        }
        console.error("Falha ao carregar câmeras:", error);
        setCamerasError(true);
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setCamerasLoading(false);
        }
      });

    return () => controller.abort();
  }, [camerasReload]);

  useEffect(() => {
    if (!camerasError) {
      return;
    }

    const retryWhenVisible = () => {
      if (document.visibilityState !== "visible") {
        return;
      }
      setCamerasError(false);
      setCamerasLoading(true);
      setCamerasReload((value) => value + 1);
    };

    window.addEventListener("focus", retryWhenVisible);
    window.addEventListener("online", retryWhenVisible);
    document.addEventListener("visibilitychange", retryWhenVisible);
    return () => {
      window.removeEventListener("focus", retryWhenVisible);
      window.removeEventListener("online", retryWhenVisible);
      document.removeEventListener("visibilitychange", retryWhenVisible);
    };
  }, [camerasError]);

  useEffect(() => {
    let controller = new AbortController();
    let hasLoaded = false;

    const load = () => {
      controller.abort();
      controller = new AbortController();
      const current = controller;

      fetchJsonWithRetry<{ items?: NeighborhoodCondition[] }>(
        "/api/conditions?limit=500",
        {
          signal: current.signal,
          retries: 2,
          timeoutMs: 12_000,
          init: { cache: "no-store" },
        },
      )
        .then((payload) => {
          if (current.signal.aborted) {
            return;
          }
          hasLoaded = true;
          setConditions(payload.items ?? []);
          setConditionsStatus("ready");
        })
        .catch(() => {
          if (!current.signal.aborted && !hasLoaded) {
            setConditionsStatus("error");
          }
        });
    };

    const refreshIfVisible = () => {
      if (document.visibilityState === "visible") {
        load();
      }
    };

    load();
    const timer = window.setInterval(refreshIfVisible, REFRESH_INTERVAL_MS);
    document.addEventListener("visibilitychange", refreshIfVisible);

    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshIfVisible);
      controller.abort();
    };
  }, [refreshInterval]);

  useEffect(() => {
    if (!showRain) {
      return;
    }
    let controller = new AbortController();

    const load = () => {
      controller.abort();
      controller = new AbortController();
      const current = controller;

      fetchJsonWithRetry<{ items?: RainStationLatest[] }>(
        "/api/rain?limit=200",
        {
          signal: current.signal,
          retries: 2,
          timeoutMs: 12_000,
          init: { cache: "no-store" },
        },
      )
        .then((payload) => {
          if (!current.signal.aborted) {
            setRainStations(payload.items ?? []);
          }
        })
        .catch(() => {
          // Mantém a última leitura válida em caso de falha pontual.
        });
    };

    const refreshIfVisible = () => {
      if (document.visibilityState === "visible") {
        load();
      }
    };

    load();
    const timer = window.setInterval(refreshIfVisible, REFRESH_INTERVAL_MS);
    document.addEventListener("visibilitychange", refreshIfVisible);

    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshIfVisible);
      controller.abort();
    };
  }, [showRain, refreshInterval]);

  useEffect(() => {
    let cancelled = false;

    const load = (force = false) => {
      void fetchCriticalMode(force).then((payload) => {
        if (!payload || cancelled) return;
        setCriticalMode(payload);

        const active = Boolean(payload.active);
        if (active === criticalActiveRef.current) return;
        criticalActiveRef.current = active;

        if (active) {
          criticalPrevRef.current = {
            showCameras,
            showRain,
            showSafety,
          };
          setShowCameras(false);
          setShowRain(true);
          setShowSafety(true);
          setSafetyStatus("loading");
          setSelectedSafetyId(null);
        } else if (criticalPrevRef.current) {
          const previous = criticalPrevRef.current;
          setShowCameras(previous.showCameras);
          setShowRain(previous.showRain);
          setShowSafety(previous.showSafety);
          setSelectedSafetyId(null);
          setHoveredCamera(null);
          setNeighborhood("");
          setDismissedDossierNeighborhood(null);
          setRegion("");
          criticalPrevRef.current = null;
        }
      });
    };

    load();
    const timer = window.setInterval(() => load(), 60_000);
    const onStageUpdated = () => load(true);
    window.addEventListener("errejota:stage-updated", onStageUpdated);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener("errejota:stage-updated", onStageUpdated);
    };
  }, [showCameras, showRain, showSafety]);

  useEffect(() => {
    if (!showSafety) {
      return;
    }
    const controller = new AbortController();

    fetchJsonWithRetry<{ items?: SafetyFacility[] }>(
      "/api/safety?limit=2000",
      {
        signal: controller.signal,
        retries: 3,
        timeoutMs: 15_000,
        init: { cache: "no-store" },
      },
    )
      .then((payload) => {
        if (controller.signal.aborted) return;
        setSafetyFacilities(payload.items ?? []);
        setSafetyStatus("ready");
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setSafetyStatus("error");
        }
      });

    return () => controller.abort();
  }, [showSafety, safetyReload]);

  useEffect(() => {
    if (!showSafety || safetyStatus !== "error") {
      return;
    }

    const retryWhenVisible = () => {
      if (document.visibilityState !== "visible") {
        return;
      }
      setSafetyStatus("loading");
      setSafetyReload((value) => value + 1);
    };

    window.addEventListener("focus", retryWhenVisible);
    window.addEventListener("online", retryWhenVisible);
    document.addEventListener("visibilitychange", retryWhenVisible);
    return () => {
      window.removeEventListener("focus", retryWhenVisible);
      window.removeEventListener("online", retryWhenVisible);
      document.removeEventListener("visibilitychange", retryWhenVisible);
    };
  }, [showSafety, safetyStatus]);

  const visibleSafetyFacilities = useMemo(
    () =>
      safetyKind === "all"
        ? safetyFacilities
        : safetyFacilities.filter((facility) => facility.kind === safetyKind),
    [safetyFacilities, safetyKind],
  );

  const neighborhoodNameBySlug = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of meta.neighborhoods) {
      map.set(item.slug, item.name);
    }
    return map;
  }, [meta.neighborhoods]);

  const safetyFacilitiesForNeighborhood = useMemo(
    () =>
      neighborhood
        ? safetyFacilities.filter(
            (facility) => facility.neighborhoodSlug === neighborhood,
          )
        : safetyFacilities,
    [safetyFacilities, neighborhood],
  );

  const safetyTypeCounts = useMemo(() => {
    const counts = {
      all: safetyFacilitiesForNeighborhood.length,
      support_point: 0,
      shelter: 0,
      hospital: 0,
      upa: 0,
      ubs: 0,
      mental_health: 0,
    };
    for (const facility of safetyFacilitiesForNeighborhood) {
      counts[facility.kind] += 1;
    }
    return counts;
  }, [safetyFacilitiesForNeighborhood]);

  const safetyDossierFacilities = useMemo(() => {
    const filtered =
      safetyKind === "all"
        ? safetyFacilitiesForNeighborhood
        : safetyFacilitiesForNeighborhood.filter(
            (facility) => facility.kind === safetyKind,
          );
    return [...filtered].sort((a, b) =>
      a.name.localeCompare(b.name, "pt-BR"),
    );
  }, [safetyFacilitiesForNeighborhood, safetyKind]);

  const selectedSafetyFacility = useMemo(
    () =>
      safetyFacilities.find(
        (facility) => facility.id === selectedSafetyId,
      ) ?? null,
    [safetyFacilities, selectedSafetyId],
  );

  const selectedSafetyNeighborhoodName = useMemo(() => {
    if (!selectedSafetyFacility?.neighborhoodSlug) return null;
    return (
      meta.neighborhoods.find(
        (item) => item.slug === selectedSafetyFacility.neighborhoodSlug,
      )?.name ?? null
    );
  }, [selectedSafetyFacility, meta.neighborhoods]);

  function reloadCameras() {
    setCamerasError(false);
    setCamerasLoading(true);
    setCamerasReload((value) => value + 1);
  }

  function retrySafety() {
    setSafetyStatus("loading");
    setSafetyReload((value) => value + 1);
  }

  function handleSafetyToggle() {
    const next = !showSafety;
    setShowSafety(next);
    setSafetyStatus("loading");
    setSelectedSafetyId(null);
    setHoveredCamera(null);
    setSelectedCameraId("");
    setNeighborhood("");
    setDismissedDossierNeighborhood(null);

    if (next) {
      safetyPrevCamerasRef.current = showCameras;
      safetyCamerasTouchedRef.current = false;
      setShowCameras(false);
    } else {
      if (!safetyCamerasTouchedRef.current) {
        setShowCameras(safetyPrevCamerasRef.current);
      }
      safetyCamerasTouchedRef.current = false;
      setRegion("");
    }
  }

  function handleCamerasToggle(value: boolean) {
    if (showSafety) {
      safetyCamerasTouchedRef.current = true;
    }
    setShowCameras(value);
  }

  function handleSelectSafetyFacility(id: string) {
    setSelectedSafetyId(id);
  }

  function handleSelectSafetyFacilityFromList(facility: SafetyFacility) {
    handleSelectSafetyFacility(facility.id);
    setSafetyFocusRequest((current) => ({
      latitude: facility.latitude,
      longitude: facility.longitude,
      key: (current?.key ?? 0) + 1,
    }));
  }

  const cameraSearchIndex = useMemo(
    () =>
      cameras.map((camera) => ({
        camera,
        haystack: normalizeText(
          [
            camera.name,
            camera.externalId,
            camera.providerName,
            camera.neighborhoodName,
            camera.regionName,
          ]
            .filter(Boolean)
            .join(" "),
        ),
      })),
    [cameras],
  );

  // Câmeras que passam pelos filtros de região, bairro e busca.
  const scopedCameras = useMemo(() => {
    const tokens = normalizeText(query).split(" ").filter(Boolean);

    return cameraSearchIndex
      .filter(({ camera }) => {
        if (region && camera.regionSlug !== region) {
          return false;
        }
        if (neighborhood && camera.neighborhoodSlug !== neighborhood) {
          return false;
        }
        return true;
      })
      .filter(({ haystack }) =>
        tokens.every((token) => haystack.includes(token)),
      )
      .map(({ camera }) => camera);
  }, [cameraSearchIndex, region, neighborhood, query]);

  const statusCounts = useMemo(() => {
    let online = 0;
    let offline = 0;
    for (const camera of scopedCameras) {
      if (camera.isOnline === true) online += 1;
      else if (camera.isOnline === false) offline += 1;
    }
    return {
      all: scopedCameras.length,
      online,
      offline,
      unknown: scopedCameras.length - online - offline,
    };
  }, [scopedCameras]);

  const filteredCameras = useMemo(() => {
    if (statusFilter === "all") {
      return scopedCameras;
    }
    return scopedCameras.filter((camera) =>
      statusFilter === "online"
        ? camera.isOnline === true
        : camera.isOnline === false,
    );
  }, [scopedCameras, statusFilter]);

  // Base dos contadores geográficos: respeita o filtro de situação para que os
  // números de região/bairro batam com o que aparece no mapa.
  const statusFilteredCameras = useMemo(() => {
    if (statusFilter === "all") return cameras;
    return cameras.filter((camera) =>
      statusFilter === "online"
        ? camera.isOnline === true
        : camera.isOnline === false,
    );
  }, [cameras, statusFilter]);

  const camerasByNeighborhood = useMemo(() => {
    const map = new Map<string, number>();
    for (const camera of statusFilteredCameras) {
      if (camera.neighborhoodSlug) {
        map.set(
          camera.neighborhoodSlug,
          (map.get(camera.neighborhoodSlug) ?? 0) + 1,
        );
      }
    }
    return map;
  }, [statusFilteredCameras]);

  const camerasByRegion = useMemo(() => {
    const map = new Map<string, number>();
    for (const camera of statusFilteredCameras) {
      if (camera.regionSlug) {
        map.set(camera.regionSlug, (map.get(camera.regionSlug) ?? 0) + 1);
      }
    }
    return map;
  }, [statusFilteredCameras]);

  const regionsWithCameras = meta.regions.filter(
    (item) => (camerasByRegion.get(item.slug) ?? 0) > 0,
  );

  const visibleNeighborhoods = meta.neighborhoods.filter(
    (item) => !region || item.regionSlug === region,
  );

  const focusPoint = useMemo(
    () =>
      selectedNeighborhood
        ? {
            latitude: selectedNeighborhood.latitude as number,
            longitude: selectedNeighborhood.longitude as number,
          }
        : null,
    [selectedNeighborhood],
  );
  const focusKey = neighborhood || region || "all";
  const focusedCamera = useMemo(
    () => cameras.find((camera) => camera.id === selectedCameraId) ?? null,
    [cameras, selectedCameraId],
  );

  function handleRegionChange(next: RegionSlug | "") {
    setHoveredCamera(null);
    setSelectedCameraId("");
    setRegion(next);
    setNeighborhood("");
    setDismissedDossierNeighborhood(neighborhood || null);
  }

  function handleNeighborhoodChange(next: string) {
    setHoveredCamera(null);
    setSelectedCameraId("");
    setNeighborhood(next);
    setDismissedDossierNeighborhood(next ? null : neighborhood || null);
    if (window.matchMedia("(max-width: 1023px)").matches) {
      setSidebarOpenPreference(false);
    }
    if (next) {
      const found = meta.neighborhoods.find((n) => n.slug === next);
      if (found) {
        setRegion(found.regionSlug as RegionSlug);
      }
    }
  }

  function handleSearchSubmit() {
    const points = filteredCameras.map(
      (camera) => [camera.longitude, camera.latitude] as [number, number],
    );
    if (points.length > 0) {
      setSearchBounds({ points, key: Date.now() });
    }
  }

  const dossierCameras = useMemo(() => {
    if (!dossierNeighborhood) return [];
    return cameras
      .filter((camera) => camera.neighborhoodSlug === dossierNeighborhood.slug)
      .filter((camera) => {
        if (statusFilter === "online") return camera.isOnline === true;
        if (statusFilter === "offline") return camera.isOnline === false;
        return true;
      })
      .sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
  }, [cameras, dossierNeighborhood, statusFilter]);

  const riskBySlug = useMemo(() => {
    const map: Record<string, AssessedFloodRiskLevel> = {};
    for (const condition of conditions) {
      if (condition.rainStatus !== "ok") {
        continue;
      }
      const assessment = assessFloodRisk(
        {
          mm1h: condition.rain1hMm,
          mm24h: condition.rain24hMm,
          mm96h: condition.rain96hMm,
        },
        condition.riskClass,
      );
      if (assessment.level !== "nao_avaliado") {
        map[condition.neighborhoodSlug] = assessment.level;
      }
    }
    return map;
  }, [conditions]);

  const selectedCondition = useMemo(
    () =>
      conditions.find(
        (condition) => condition.neighborhoodSlug === neighborhood,
      ) ?? null,
    [conditions, neighborhood],
  );

  // O risco é contextual e local: cruza os limiares de chuva (1h/24h/96h)
  // com o ISMFI do bairro. Bairro seco não recebe selo nem preenchimento.
  const floodRisk = useMemo(
    () =>
      assessFloodRisk(
        {
          mm1h: selectedCondition?.rain1hMm ?? null,
          mm24h: selectedCondition?.rain24hMm ?? null,
          mm96h: selectedCondition?.rain96hMm ?? null,
        },
        selectedCondition?.riskClass ?? null,
      ),
    [selectedCondition],
  );

  const isRainingHere =
    floodRisk.rainHasData &&
    floodRisk.rainAlert !== "nenhum" &&
    selectedCondition?.rainStatus === "ok";

  const riskOverlay = useMemo<{
    slug: string;
    level: AssessedFloodRiskLevel;
  } | null>(() => {
    if (!dossierOpen || !neighborhood || !isRainingHere) {
      return null;
    }
    if (floodRisk.level === "nao_avaliado") {
      return null;
    }
    return { slug: neighborhood, level: floodRisk.level };
  }, [dossierOpen, neighborhood, isRainingHere, floodRisk.level]);

  const rightPanelOpen = dossierOpen || showSafety;

  return (
    <div className="app-ui fixed inset-x-0 bottom-0 top-8 z-[100] overflow-hidden bg-background lg:relative lg:inset-auto lg:z-auto lg:flex lg:min-h-0 lg:flex-1 lg:flex-col">
      <div className="relative h-full w-full overflow-hidden lg:h-auto lg:min-h-0 lg:flex-1">
        {sidebarOpen ? (
          <button
            type="button"
            aria-label="Fechar menu"
            onClick={() => setSidebarOpenPreference(false)}
            className="absolute inset-0 z-30 bg-black/35 backdrop-blur-[1px] lg:hidden"
          />
        ) : null}
          <aside
            aria-label="Filtros e bairros"
            aria-hidden={!sidebarOpen}
            inert={!sidebarOpen}
            data-tour="index"
            className={`absolute inset-y-0 left-0 z-40 flex w-[min(92vw,20rem)] flex-col overflow-hidden rounded-r-2xl border-r border-line bg-card shadow-2xl transition-transform duration-300 ease-out motion-reduce:transition-none lg:inset-y-4 lg:left-4 lg:w-[20rem] lg:rounded-2xl lg:border ${
              sidebarOpen
                ? "translate-x-0"
                : "-translate-x-[calc(100%+1rem)]"
            }`}
          >
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-3 lg:hidden">
              <span className="font-sans text-[10px] font-semibold uppercase tracking-[0.12em] text-muted">
                Filtros
              </span>
              <ThemeToggle />
            </div>

            <div className="hidden items-center justify-between gap-2 border-b border-line px-4 py-3 lg:flex">
              <span className="font-sans text-[10px] font-semibold uppercase tracking-[0.12em] text-muted">
                Filtros
              </span>
            </div>

            <div className="px-3 pb-3 pt-3">
              <label className="flex items-center gap-2 rounded-xl border border-line bg-background px-3 shadow-sm transition-all focus-within:border-brand/50 focus-within:ring-2 focus-within:ring-brand/10">
                <Search aria-hidden className="size-3.5 shrink-0 text-muted" />
                <input
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      handleSearchSubmit();
                    }
                  }}
                  placeholder="Buscar câmera ou bairro"
                  aria-label="Buscar câmeras no mapa"
                  className="h-10 min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-muted/60 [&::-webkit-search-cancel-button]:hidden"
                />
                {query ? (
                  <button
                    type="button"
                    onClick={() => setQuery("")}
                    aria-label="Limpar busca"
                    className="grid size-7 shrink-0 place-items-center rounded-lg text-muted transition-colors hover:bg-brand/10 hover:text-brand"
                  >
                    <X aria-hidden className="size-3.5" />
                  </button>
                ) : (
                  <kbd
                    aria-hidden
                    className="hidden shrink-0 rounded-md border border-line bg-card px-1.5 py-0.5 text-[9px] font-medium text-muted lg:inline-flex"
                  >
                    Enter
                  </kbd>
                )}
              </label>
            </div>

            <div className="flex min-h-0 flex-1 flex-col px-4 pt-2 pb-4">

              <h4 className="mt-0 font-sans text-[10px] font-semibold uppercase tracking-[0.12em] text-muted">
                Situação
              </h4>
              <div className="mt-2 flex flex-nowrap items-center gap-1">
                <Chip
                  active={statusFilter === "all"}
                  onClick={() => setStatusFilter("all")}
                  count={statusCounts.all}
                >
                  Todas
                </Chip>
                <Chip
                  active={statusFilter === "online"}
                  onClick={() => setStatusFilter("online")}
                  count={statusCounts.online}
                >
                  <span
                    className="size-1.5 shrink-0 rounded-[1px] bg-brand"
                    aria-hidden
                  />
                  Online
                </Chip>
                <Chip
                  active={statusFilter === "offline"}
                  onClick={() => setStatusFilter("offline")}
                  count={statusCounts.offline}
                >
                  <span
                    className="size-2 shrink-0 rounded-full bg-foreground opacity-30"
                    aria-hidden
                  />
                  Offline
                </Chip>
              </div>

              <h4 className="mt-4 font-sans text-[10px] font-semibold uppercase tracking-[0.12em] text-muted">
                Região
              </h4>
              <div className="mt-2 flex flex-wrap gap-1">
                <Chip
                  active={region === ""}
                  onClick={() => handleRegionChange("")}
                  count={statusFilteredCameras.length}
                >
                  Todas
                </Chip>
                {regionsWithCameras.map((item) => (
                  <Chip
                    key={item.slug}
                    active={region === item.slug}
                    onClick={() => handleRegionChange(item.slug as RegionSlug)}
                    count={camerasByRegion.get(item.slug) ?? 0}
                  >
                    <span
                      className="size-1.5 shrink-0 rounded-[1px]"
                      style={{
                        background:
                          REGION_COLORS[item.slug as keyof typeof REGION_COLORS] ?? "#57534e",
                      }}
                      aria-hidden
                    />
                    {item.name}
                  </Chip>
                ))}
              </div>
              <section className="mt-4 flex min-h-0 flex-1 flex-col border-t border-line/70 pt-3">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <h4 className="font-sans text-[10px] font-semibold uppercase tracking-[0.12em] text-muted">
                    Bairros
                  </h4>
                  <span className="font-sans text-[10px] tabular-nums text-muted">
                    {visibleNeighborhoods.length}
                  </span>
                </div>
                <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto pr-1">
                  <button
                    type="button"
                    onClick={() => handleNeighborhoodChange("")}
                    aria-pressed={!neighborhood}
                    style={
                      !neighborhood
                        ? {
                            borderLeftColor:
                              "var(--stage-color, var(--theme-accent))",
                          }
                        : undefined
                    }
                    className={`flex w-full items-center justify-between gap-2 rounded-lg border-l-2 px-2.5 py-2 text-left text-xs transition-colors ${
                      !neighborhood
                        ? "font-semibold text-foreground"
                        : "border-l-transparent text-muted hover:text-foreground"
                    }`}
                  >
                    <span>Todos os bairros</span>
                  </button>
                  {visibleNeighborhoods.map((item) => (
                    <button
                      key={item.slug}
                      type="button"
                      onClick={() => handleNeighborhoodChange(item.slug)}
                      aria-pressed={neighborhood === item.slug}
                      style={
                        neighborhood === item.slug
                          ? {
                              borderLeftColor:
                                "var(--stage-color, var(--theme-accent))",
                            }
                          : undefined
                      }
                      className={`flex w-full items-center justify-between gap-2 rounded-lg border-l-2 px-2.5 py-2 text-left text-xs transition-colors ${
                        neighborhood === item.slug
                          ? "font-semibold text-foreground"
                          : "border-l-transparent text-muted hover:text-foreground"
                      }`}
                    >
                      <span className="min-w-0 truncate">{item.name}</span>
                      <span className="shrink-0 font-sans text-[10px] tabular-nums text-muted">
                        {camerasByNeighborhood.get(item.slug) ?? 0}
                      </span>
                    </button>
                  ))}
                </div>
              </section>
            </div>

            <div className="px-4 pb-3 pt-2">
              <div className="grid grid-cols-4 gap-1" data-tour="layers">
                <ShowToggle
                  show={showCameras}
                  onToggle={handleCamerasToggle}
                  icon={CameraIcon}
                  label="Câmeras"
                  labelOn="Ocultar câmeras"
                  labelOff="Mostrar câmeras"
                />
                <ShowToggle
                  show={showSafety}
                  onToggle={handleSafetyToggle}
                  icon={ShieldCheck}
                  label="Ajuda"
                  labelOn="Ocultar ajuda"
                  labelOff="Mostrar ajuda"
                  dataTour="help"
                />
                <ShowToggle
                  show={showRain}
                  onToggle={setShowRain}
                  icon={CloudRain}
                  label="Chuva"
                  labelOn="Ocultar chuva"
                  labelOff="Mostrar chuva"
                  dataTour="rain"
                />
                <ShowToggle
                  show={show3d}
                  onToggle={setShow3d}
                  icon={Building2}
                  label="3D"
                  labelOn="Ocultar 3D"
                  labelOff="Mostrar 3D"
                  dataTour="3d"
                />
              </div>
            </div>
            </div>

            <div className="shrink-0 border-t border-line px-4 py-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-[10px] leading-relaxed text-muted">
                  Desenvolvido por Victor Capilé ·{" "}
                  <a
                    href="https://github.com/victorcapile/errejota-live"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-foreground hover:text-accent"
                  >
                    GitHub
                  </a>
                </p>
                <Link
                  href="/sobre"
                  className="shrink-0 text-[10px] font-medium uppercase tracking-[0.08em] text-muted transition-colors hover:text-foreground lg:hidden"
                >
                  Sobre
                </Link>
              </div>
            </div>
          </aside>

          {sidebarOpen ? (
            <button
              type="button"
              onClick={() => setSidebarOpenPreference(false)}
              aria-label="Recolher menu"
              title="Recolher menu"
              className="absolute left-[min(92vw,20rem)] top-1/2 z-50 grid size-7 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full border border-line bg-card text-muted shadow-sm transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand lg:left-[21rem]"
            >
              <ChevronLeft aria-hidden className="size-4" />
            </button>
          ) : null}

          <main
            className="absolute inset-0 overflow-hidden bg-background"
            data-right-panel-open={rightPanelOpen ? "true" : "false"}
            data-tour="map"
          >
            <MapCanvas
              cameras={filteredCameras}
              onSelectNeighborhood={handleNeighborhoodChange}
              showCameras={showCameras}
              rainOpacity={showRain ? (dossierOpen ? 0.5 : 1) : 0}
              rainStations={rainStations}
              show3d={show3d}
              highlightedCamera={hoveredCamera ?? focusedCamera}
              focusedCamera={focusedCamera}
              focusPoint={focusPoint}
              focusKey={focusKey}
              riskOverlay={riskOverlay}
              riskBySlug={riskBySlug}
              showGlobalRisk={advancedMode}
              fitBoundsRequest={searchBounds}
              resetViewRequest={resetViewRequest}
              locateRequest={locateRequest}
              theme={theme}
              safetyFacilities={visibleSafetyFacilities}
              showSafety={showSafety}
              selectedSafetyId={selectedSafetyId}
              onSelectSafetyFacility={handleSelectSafetyFacility}
              safetyFocusRequest={safetyFocusRequest}
            />

            {!showSafety && dossierOpen && !selectedSafetyFacility && selectedCondition ? (
              <div className="absolute inset-x-3 bottom-[calc(min(max(38dvh,14rem),22rem)+0.75rem)] z-20 lg:hidden">
                <RainConditionCard condition={selectedCondition} />
              </div>
            ) : null}

            <button
              type="button"
              onClick={() => setLocateRequest((request) => request + 1)}
              aria-label="Centralizar minha localização"
              title="Centralizar minha localização"
              className={`absolute right-3 bottom-[calc(7rem+env(safe-area-inset-bottom))] z-10 grid size-8 place-items-center rounded-lg border border-line bg-card text-foreground transition-colors hover:text-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand lg:bottom-auto lg:top-[8rem] ${
                rightPanelOpen
                  ? "lg:right-[calc(24rem+10px)]"
                  : "lg:right-[10px]"
              }`}
            >
              <LocateFixed aria-hidden className="size-4" />
            </button>

            {!showSafety ? (
              <div
                className={`pointer-events-none absolute right-4 top-[max(1rem,env(safe-area-inset-top))] z-20 max-w-[calc(100vw-2rem)] ${
                  dossierOpen
                    ? "lg:right-[calc(24rem+10px)]"
                    : "lg:right-[10px]"
                }`}
              >
              <div className="pointer-events-auto flex h-8 max-w-full items-center gap-3 rounded-full border border-line bg-card px-3 shadow-sm font-sans text-[10px] uppercase tracking-[0.08em]">
                {camerasLoading ? (
                  <span className="text-muted">Carregando…</span>
                ) : camerasError ? (
                  <button
                    type="button"
                    onClick={reloadCameras}
                    title="As câmeras não carregaram. Tentar novamente."
                    className="whitespace-nowrap text-amber-700 transition-colors hover:text-accent dark:text-amber-400"
                  >
                    Recarregar câmeras
                  </button>
                ) : (
                  <>
                    <span className="flex items-center gap-1.5 whitespace-nowrap font-medium text-foreground">
                      <span
                        aria-hidden
                        className="size-1.5 rounded-full bg-brand"
                      />
                      <CameraIcon
                        aria-hidden
                        className="size-3 shrink-0 text-muted"
                      />
                      {statusCounts.online} online
                    </span>
                    <span className="flex items-center gap-1.5 whitespace-nowrap text-muted">
                      <span
                        aria-hidden
                        className="size-1.5 rounded-full bg-muted/50"
                      />
                      {statusCounts.offline} offline
                    </span>
                  </>
                )}
              </div>
            </div>
            ) : null}

            {!showSafety && dossierNeighborhood ? (
              <CameraDossierPanel
                neighborhood={dossierNeighborhood}
                neighborhoodCameras={dossierCameras}
                open={dossierOpen}
                onClose={() => {
                  setHoveredCamera(null);
                  setNeighborhood("");
                  setRegion("");
                  setDismissedDossierNeighborhood(null);
                  setResetViewRequest((value) => value + 1);
                }}
                onHoverCamera={setHoveredCamera}
                condition={selectedCondition}
                conditionStatus={conditionsStatus}
                statusFilter={statusFilter}
              />
            ) : null}

            {showSafety && !selectedSafetyFacility ? (
              <SafetyFacilityListPanel
                title={selectedNeighborhood?.name ?? "Ajuda"}
                subtitle={
                  selectedNeighborhood
                    ? `Equipamentos públicos de apoio · ${selectedNeighborhood.regionName}`
                    : "Equipamentos públicos de apoio da cidade"
                }
                facilities={safetyDossierFacilities}
                kind={safetyKind}
                onKindChange={setSafetyKind}
                counts={safetyTypeCounts}
                status={safetyStatus}
                selectedId={selectedSafetyId}
                onSelect={handleSelectSafetyFacilityFromList}
                onRetry={retrySafety}
                onClose={handleSafetyToggle}
                neighborhoodNameBySlug={neighborhoodNameBySlug}
              />
            ) : null}

            {selectedSafetyFacility ? (
              <div
                className="panel-enter absolute inset-x-0 bottom-0 z-30 flex h-[38dvh] min-h-56 max-h-[22rem] w-full flex-col rounded-t-2xl border border-line border-t-2 bg-card pb-[env(safe-area-inset-bottom)] shadow-2xl lg:inset-y-4 lg:right-4 lg:left-auto lg:h-auto lg:min-h-0 lg:max-h-none lg:w-[23rem] lg:rounded-2xl lg:border lg:border-t-2"
                style={{
                  borderTopColor:
                    "var(--stage-color, var(--theme-accent))",
                }}
              >
                <SafetyFacilityCard
                  facility={selectedSafetyFacility}
                  neighborhoodName={selectedSafetyNeighborhoodName}
                  onClose={() => setSelectedSafetyId(null)}
                />
              </div>
            ) : null}

            {!sidebarOpen ? (
              <>
                <button
                  type="button"
                  onClick={() => setSidebarOpenPreference(true)}
                  aria-label="Abrir menu de filtros e bairros"
                  title="Abrir menu de filtros e bairros"
                  data-tour="index"
                  className="absolute left-4 top-[max(1rem,env(safe-area-inset-top))] z-40 grid size-9 place-items-center rounded-lg border border-line bg-card text-foreground transition-colors hover:border-foreground/40 hover:text-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand lg:hidden"
                >
                  <Menu aria-hidden className="size-4" />
                </button>
                <button
                  type="button"
                  onClick={() => setSidebarOpenPreference(true)}
                  aria-label="Abrir filtros e bairros"
                  title="Abrir filtros"
                  data-tour="index"
                  className="absolute inset-y-0 left-0 z-40 hidden w-10 flex-col items-center justify-between border-r border-line bg-card py-4 text-muted transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand lg:flex"
                >
                  <span className="font-sans text-[10px] font-semibold uppercase tracking-[0.16em] [writing-mode:vertical-rl]">
                    Filtros
                  </span>
                  <ChevronRight aria-hidden className="size-4" />
                </button>
              </>
            ) : null}
          </main>
      </div>

      <WelcomeTour
        sidebarOpen={sidebarOpen}
        onSidebarChange={setSidebarOpenPreference}
      />
    </div>
  );
}

function ShowToggle({
  show,
  onToggle,
  icon: Icon,
  label,
  labelOn,
  labelOff,
  dataTour,
}: {
  show: boolean;
  onToggle: (value: boolean) => void;
  icon: React.ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
  label: string;
  labelOn: string;
  labelOff: string;
  dataTour?: string;
}) {
  return (
    <button
      type="button"
      onClick={() => onToggle(!show)}
      aria-pressed={show}
      aria-label={show ? labelOn : labelOff}
      title={show ? labelOn : labelOff}
      data-tour={dataTour}
      className="flex w-full min-w-0 flex-col items-center gap-1 rounded-lg border border-line px-1 py-1.5 transition-colors hover:border-brand/40 hover:bg-background/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
    >
      <span
        aria-hidden
        className={`grid size-7 shrink-0 place-items-center rounded-md border transition-colors ${
          show
            ? "border-foreground bg-foreground text-background"
            : "border-line text-muted"
        }`}
      >
        <Icon aria-hidden className="size-3.5" />
      </span>
      <span
        className={`w-full truncate text-center text-[9px] font-medium leading-tight ${
          show ? "text-foreground" : "text-muted"
        }`}
      >
        {label}
      </span>
    </button>
  );
}
