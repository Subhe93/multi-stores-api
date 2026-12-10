import { IsBoolean, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import {
  UNTRANSLATED_POLICIES,
  type UntranslatedPolicy,
} from '../supplier-sync.constants';

// Request shape of the supplier-text settings route, phase 8 branch (a)
// (plans/namez-business/PHASE8-DESIGN.md, section 2). No key, no provider,
// no model, no budget: branch (a) reads the supplier's own Swedish only.
// The service checks that the target is the store's primary locale and
// that both languages are languages of the connection
// (SUPPLIER_TRANSLATION_LANG_INVALID), and refuses a save while a run is
// active (SUPPLIER_RUN_ACTIVE).

/** PUT /stores/my/supplier-sync/translation. */
export class UpdateTextSettingsDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  /** The supplier language whose text is written ('sv-SE'). */
  @IsOptional()
  @IsString()
  @MaxLength(10)
  target_lang?: string;

  /** The fallback language ('en-GB'). */
  @IsOptional()
  @IsString()
  @MaxLength(10)
  source_lang?: string;

  @IsOptional()
  @IsIn(UNTRANSLATED_POLICIES)
  untranslated?: UntranslatedPolicy;
}
