import { FilterX } from "lucide-react";
import { useI18n } from "../../shared/i18n";
import type { GalleryFilters, indexGallery } from "./gallery-model";

export function GalleryFilterBar({ count, filters, index, onChange }: {
  count: number;
  filters: GalleryFilters;
  index: ReturnType<typeof indexGallery>;
  onChange: (filters: GalleryFilters) => void;
}) {
  const { t } = useI18n();
  function select(field: "model" | "provider" | "size", label: string, values: string[]) {
    const selected = filters[field];
    const options = selected !== undefined && !values.includes(selected) ? [selected, ...values] : values;
    // The empty value means "all"; trimmed metadata can never be a single space.
    const valueOf = (value?: string) => value === undefined ? "" : value || " ";
    return (
      <label>
        {label}
        <select
          name={field}
          value={valueOf(selected)}
          onChange={event => onChange({ ...filters, [field]: event.target.value ? event.target.value.trim() : undefined })}
        >
          <option value="">{t("galleryAll")}</option>
          {options.map(value => (
            <option key={value} value={valueOf(value)}>
              {(field === "provider" ? index.providers.get(value) ?? value : value) || t("galleryUnknown")}
            </option>
          ))}
        </select>
      </label>
    );
  }

  return (
    <div className="gallery-filters" role="group" aria-label={t("galleryFilters")}>
      {select("model", t("galleryModel"), index.models)}
      {select("provider", t("galleryProvider"), [...index.providers.keys()])}
      {select("size", t("galleryActualSize"), index.sizes)}
      <label>
        {t("galleryDateFrom")}
        <input type="date" value={filters.from ?? ""} max={filters.to || undefined}
          onChange={event => onChange({ ...filters, from: event.target.value })} />
      </label>
      <label>
        {t("galleryDateTo")}
        <input type="date" value={filters.to ?? ""} min={filters.from || undefined}
          onChange={event => onChange({ ...filters, to: event.target.value })} />
      </label>
      <div className="gallery-filters__summary">
        <output aria-live="polite">{t("galleryMatches", { count, total: index.entries.length })}</output>
        <button className="secondary-action" type="button" onClick={() => onChange({})}>
          <FilterX className="size-4" aria-hidden="true" />
          {t("galleryReset")}
        </button>
      </div>
    </div>
  );
}
