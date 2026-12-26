import { IsIn, IsString, Matches, MaxLength } from 'class-validator';

/** Platforms of the ShopsDoor Orders app. */
export const PUSH_PLATFORMS = ['android', 'ios'] as const;
export type PushPlatform = (typeof PUSH_PLATFORMS)[number];

/** Languages a push text exists in (the app's languages). */
export const PUSH_LOCALES = ['ar', 'en', 'sv'] as const;
export type PushLocale = (typeof PUSH_LOCALES)[number];

/**
 * An Expo push token: `ExponentPushToken[...]` or `ExpoPushToken[...]`.
 * Anything else (a raw FCM / APNs token, free text) is refused.
 */
export const EXPO_PUSH_TOKEN_RE = /^Expo(nent)?PushToken\[[A-Za-z0-9_-]+\]$/;
export const EXPO_PUSH_TOKEN_MAX = 255;

// POST /devices: register this phone, or refresh / re-bind a known token.
export class RegisterDeviceDto {
  @IsString()
  @MaxLength(EXPO_PUSH_TOKEN_MAX)
  @Matches(EXPO_PUSH_TOKEN_RE, {
    message: 'expo_push_token must be an Expo push token',
  })
  expo_push_token: string;

  @IsIn(PUSH_PLATFORMS)
  platform: PushPlatform;

  @IsIn(PUSH_LOCALES)
  locale: PushLocale;
}
