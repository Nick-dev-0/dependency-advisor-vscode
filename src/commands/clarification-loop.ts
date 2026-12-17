export interface ClarificationSteps {
    // Runs one request. Resolves to the follow-up question of the model, or to undefined when nothing more is needed.
    run(question: string): Promise<string | undefined>;
    // Resolves to undefined when the person closes the prompt.
    ask(followUp: string, previousQuestion: string): Promise<string | undefined>;
    giveUp(): void;
}

// The limit is checked before asking, so every answer that is typed is also searched for.
export async function runWithClarifications(firstQuestion: string | undefined, maxFollowUps: number, steps: ClarificationSteps): Promise<void> {
    let question = firstQuestion;

    for (let asked = 0; question !== undefined; asked++) {
        const followUp = await steps.run(question);

        if (followUp === undefined) {
            return;
        }

        if (asked >= maxFollowUps) {
            steps.giveUp();
            return;
        }

        question = await steps.ask(followUp, question);
    }
}
