'use client';

import { FC } from 'react';
import { ReactTags } from 'react-tag-autocomplete';
import countries from 'i18n-iso-countries';
import countriesEn from 'i18n-iso-countries/langs/en.json';
import { Select } from '@gitroom/react/form/select';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import {
  FACEBOOK_LOCALES,
  FACEBOOK_MAX_COUNTRIES,
} from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/facebook.dto';

countries.registerLocale(countriesEn);

const countryOptions = Object.entries(
  countries.getNames('en', { select: 'official' })
)
  // Kosovo has no official ISO code, so the settings DTO would reject it
  .filter(([value]) => value !== 'XK')
  .map(([value, label]) => ({ value, label }))
  .sort((a, b) => a.label.localeCompare(b.label));

const localeOptions = FACEBOOK_LOCALES.map((p) => ({
  value: p.id,
  label: p.name,
}));

const AudienceTags: FC<{
  name: string;
  label: string;
  placeholder: string;
  options: { value: string | number; label: string }[];
  max?: number;
}> = ({ name, label, placeholder, options, max }) => {
  const { watch, setValue } = useSettings();
  // posts created through the API may hold lowercase country codes
  const value: (string | number)[] = (watch(name) || []).map(
    (p: string | number) => (typeof p === 'string' ? p.toUpperCase() : p)
  );
  const update = (newValue: (string | number)[]) =>
    setValue(name, newValue, { shouldValidate: true, shouldDirty: true });

  return (
    <div>
      <div className="text-[14px] mb-[6px]">{label}</div>
      <ReactTags
        id={name}
        labelText={label}
        collapseOnSelect
        placeholderText={placeholder}
        suggestions={options}
        selected={value.map(
          (p) => options.find((o) => o.value === p) || { value: p, label: `${p}` }
        )}
        onAdd={(tag) => {
          if (!max || value.length < max) {
            update([...value, tag.value as string | number]);
          }
        }}
        onDelete={(index) => update(value.filter((_, i) => i !== index))}
      />
    </div>
  );
};

export const FacebookAudience: FC = () => {
  const t = useT();
  const { watch, setValue } = useSettings();
  const hasAudience =
    !!watch('audience_countries')?.length || !!watch('audience_locales')?.length;

  return (
    <div className="mt-[18px] flex flex-col gap-[12px]">
      <AudienceTags
        name="audience_countries"
        label={t(
          'facebook_audience_countries',
          'Audience countries (optional, up to 25)'
        )}
        placeholder={t('facebook_audience_add_country', 'Add a country')}
        options={countryOptions}
        max={FACEBOOK_MAX_COUNTRIES}
      />
      <AudienceTags
        name="audience_locales"
        label={t('facebook_audience_languages', 'Audience languages (optional)')}
        placeholder={t('facebook_audience_add_language', 'Add a language')}
        options={localeOptions}
      />
      {hasAudience && (
        <Select
          label={t('facebook_audience_mode', 'Who can see the post')}
          hideErrors
          name="audience_mode"
          disableForm
          value={watch('audience_mode') || 'prefer'}
          onChange={(e) =>
            setValue('audience_mode', e.target.value, { shouldDirty: true })
          }
        >
          <option value="prefer">
            {t(
              'facebook_audience_prefer',
              'Everyone, but prefer the selected audience'
            )}
          </option>
          <option value="restrict">
            {t(
              'facebook_audience_restrict',
              'Only the selected audience (hidden from everyone else)'
            )}
          </option>
        </Select>
      )}
    </div>
  );
};
