import { ObjectId } from "mongodb";
import { BaseEntity } from "../../../entity.js";

export interface SettingEntity extends BaseEntity {
    botId: string;
    name: string;
    value: unknown;
    updatedBy: ObjectId;
}

export interface SettingsSubjects {
    Setting: SettingEntity;
}
