import { useEffect, useState } from "react";
import type { GalleryImageItem, GalleryResponse } from "@gpt-image-canvas/shared";
import { localizedApiErrorMessage, useI18n, type Locale, type Translate } from "../../shared/i18n";

export function useGallery(provided?: GalleryImageItem[]) {
  const { locale, t } = useI18n();
  const [items, setItems] = useState<GalleryImageItem[]>([]);
  const [isLoading, setIsLoading] = useState(!provided);
  const [error, setError] = useState("");

  useEffect(() => {
    if (provided) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function loadGallery() {
      setIsLoading(true);
      setError("");
      try {
        const response = await fetch("/api/gallery", { signal });
        if (!response.ok) throw new Error(await readGalleryError(response, locale, t));
        const body = (await response.json()) as GalleryResponse;
        if (!Array.isArray(body?.items)) throw new Error(t("galleryServiceInvalidData"));
        if (!signal.aborted) setItems(body.items);
      } catch (cause) {
        if (!signal.aborted) setError(cause instanceof Error ? cause.message : t("galleryLoadFailed"));
      } finally {
        if (!signal.aborted) setIsLoading(false);
      }
    }
    void loadGallery();
    return () => controller.abort();
  }, [provided, locale, t]);

  return { items: provided ?? items, setItems, isLoading: !provided && isLoading, error: provided ? "" : error, setError };
}

export async function readGalleryError(response: Response, locale: Locale, t: Translate): Promise<string> {
  try {
    const body = (await response.json()) as { error?: { code?: string; message?: string } };
    return localizedApiErrorMessage({
      code: body.error?.code,
      fallbackMessage: body.error?.message,
      fallbackText: t("galleryRequestFailed", { status: response.status }),
      locale,
      status: response.status
    });
  } catch {
    return t("galleryRequestFailed", { status: response.status });
  }
}
