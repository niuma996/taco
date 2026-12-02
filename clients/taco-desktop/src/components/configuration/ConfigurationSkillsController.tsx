import { useConfigurationScope } from "../../hooks/useConfigurationScope";
import { useSkillsPane } from "../../hooks/useSkillsPane";
import { prioritizeAssociatedDir } from "../../lib/configurationScope";
import { SkillsPane } from "../../views/SkillsPane";
import {
    type ConfigurationControllerProps,
    ConfigurationPageLayout,
} from "./ConfigurationPageLayout";

export function ConfigurationSkillsController(props: ConfigurationControllerProps) {
    const { active, client } = props;
    const configuration = useConfigurationScope({
        ...props,
        requestedScope: props.requestedScope,
        requestedScopeKey: props.requestedScopeKey,
        requestedDir: props.requestedDir,
    });
    const skills = useSkillsPane(
        client,
        active,
        configuration.targetCwd,
        configuration.scope,
        configuration.associatedDir,
    );

    if (!active) return null;
    return (
        <ConfigurationPageLayout {...props} variant="catalog" configuration={configuration}>
            <SkillsPane
                skills={skills.skills}
                totalCount={skills.totalCount}
                skillsError={skills.skillsError}
                query={skills.query}
                onQueryChange={skills.setQuery}
                diagnostics={skills.diagnostics}
                selectedName={skills.selectedSkillName ?? skills.skills[0]?.name ?? null}
                onSelect={skills.setSelectedSkillName}
                content={skills.skillContent}
                frontmatter={skills.skillFrontmatter}
                body={skills.skillBody}
                contentLoading={skills.skillContentLoading}
                contentError={skills.skillContentError}
                editorScope={
                    configuration.scope === "global"
                        ? "global"
                        : configuration.scope === "workspace"
                          ? "workspace"
                          : configuration.scope === "associated"
                            ? "associated"
                            : undefined
                }
                associatedDirs={prioritizeAssociatedDir(
                    skills.associatedDirs,
                    configuration.associatedDir,
                )}
                saving={skills.saving}
                onSaveSkill={skills.saveSkill}
                onDeleteSkill={skills.deleteSkill}
            />
        </ConfigurationPageLayout>
    );
}
