import {
    Object as TObject,
    String as TString,
    type Static,
} from "@sinclair/typebox";

export type WebappSessionBody = Static<typeof webappSessionBodySchema>;

export const webappSessionBodySchema = TObject({
    bot: TString({ pattern: "^\\d{1,20}$" }),
    initData: TString({ minLength: 1, maxLength: 4096 }),
});

export const webappSessionSchema = TObject({
    token: TString(),
});
