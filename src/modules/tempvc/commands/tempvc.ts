import {
	ChannelType,
	type Guild,
	PermissionFlagsBits,
	SlashCommandBuilder,
} from "discord.js";
import { defineCommand } from "@/define";
import { CommandCategory } from "@/types";
import { channelMention, EmbedFormatter, userMention } from "@/utils/format";
import {
	addGenerator,
	isGenerator,
	listApelidos,
	listGenerators,
	listOwnedChannels,
	removeGenerator,
	setApelido,
} from "../repository";

// Limite do próprio Discord pra nome de canal - o apelido vira um, então não pode passar disso.
const MAX_APELIDO_LENGTH = 100;

// ponytail: cap simples pra nunca estourar o limite de 4096 caracteres da description do embed -
// paginação de verdade (como o /help) se algum servidor realmente precisar listar mais que isso.
const MAX_LIST_ITEMS = 40;

// O Discord só deixa renomear um canal 2x a cada 10 min - passando disso a request fica na fila
// do discord.js esperando o limite. Não segura a resposta por tanto tempo: avisa e deixa na fila.
const RENAME_WAIT_MS = 5_000;

export default defineCommand({
	name: "tempvc",
	description: "Canais de voz temporários.",
	category: CommandCategory.UTILITY,
	showOnHelp: true,

	options: new SlashCommandBuilder()
		.addSubcommand((sub) =>
			sub
				.setName("renomear")
				.setDescription(
					"Renomeia seu canal temporário (o atual e os próximos).",
				)
				.addStringOption((opt) =>
					opt
						.setName("nome")
						.setDescription("Novo nome do canal")
						.setMaxLength(MAX_APELIDO_LENGTH)
						.setRequired(true),
				)
				.addUserOption((opt) =>
					opt
						.setName("user")
						.setDescription(
							"De quem renomear o canal (padrão: você mesmo). Requer Gerenciar Canais para outra pessoa.",
						),
				),
		)
		.addSubcommand((sub) =>
			sub
				.setName("gerador")
				.setDescription(
					"Marca/desmarca um canal como gerador de canais temporários.",
				)
				.addChannelOption((opt) =>
					opt
						.setName("canal")
						.setDescription("O canal de voz a marcar/desmarcar")
						.addChannelTypes(ChannelType.GuildVoice)
						.setRequired(true),
				),
		)
		.addSubcommand((sub) =>
			sub
				.setName("geradores")
				.setDescription("Lista os canais geradores deste servidor."),
		)
		.addSubcommand((sub) =>
			sub
				.setName("apelidos")
				.setDescription("Lista os apelidos configurados neste servidor."),
		),

	async executeAsSlash(interaction, _client) {
		if (!interaction.guild) {
			await interaction.reply({
				...EmbedFormatter.error("Só funciona em servidores!"),
				ephemeral: true,
			});
			return;
		}

		const guild = interaction.guild;
		const sub = interaction.options.getSubcommand(true);
		const hasManageChannels = () =>
			interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels) ??
			false;

		if (sub === "renomear") {
			const targetUser = interaction.options.getUser("user");
			const isSelf = !targetUser || targetUser.id === interaction.user.id;

			if (!isSelf && !hasManageChannels()) {
				await interaction.reply({
					...EmbedFormatter.error(
						"Você precisa da permissão **Gerenciar Canais** para renomear o canal de outra pessoa.",
					),
					ephemeral: true,
				});
				return;
			}

			await interaction.deferReply({ ephemeral: true });
			const name = interaction.options.getString("nome", true).trim();
			const reply = await renomear(
				guild,
				targetUser?.id ?? interaction.user.id,
				name,
				isSelf ? undefined : targetUser.toString(),
			);
			await interaction.editReply(reply);
			return;
		}

		// "gerador", "geradores" e "apelidos" - não dá pra usar o
		// default_member_permissions do próprio SlashCommandBuilder (isso vale
		// pro comando inteiro, não por subcomando), então checa aqui.
		if (!hasManageChannels()) {
			await interaction.reply({
				...EmbedFormatter.error(
					"Você precisa da permissão **Gerenciar Canais** para isso.",
				),
				ephemeral: true,
			});
			return;
		}

		if (sub === "geradores") {
			const reply = await buildGeneratorsEmbed(guild.id);
			await interaction.reply({ ...reply, ephemeral: true });
			return;
		}

		if (sub === "apelidos") {
			const reply = await buildApelidosEmbed(guild.id);
			await interaction.reply({ ...reply, ephemeral: true });
			return;
		}

		const channel = interaction.options.getChannel("canal", true);
		const reply = await toggleGenerator(
			guild.id,
			channel.id,
			channel.name ?? channel.id,
		);
		await interaction.reply({ ...reply, ephemeral: true });
	},

	async executeAsPrefix(message, args, _client) {
		if (!message.guild) {
			await message.reply(EmbedFormatter.error("Só funciona em servidores!"));
			return;
		}

		const guild = message.guild;
		const sub = args.getSubcommand();
		const hasManageChannels = () =>
			message.member?.permissions.has(PermissionFlagsBits.ManageChannels) ??
			false;

		if (sub === "renomear") {
			// O nome é texto livre com espaços e vem antes do user opcional - o schema só sabe
			// fazer o ÚLTIMO campo guloso, então separa na mão: menção no fim = user.
			const tokens = [...args.getRawArgs()];
			const mentionId = tokens.at(-1)?.match(/^<@!?(\d+)>$/)?.[1];
			if (mentionId) tokens.pop();
			const name = tokens.join(" ").trim();

			const targetId = mentionId ?? message.author.id;
			const isSelf = targetId === message.author.id;

			if (!isSelf && !hasManageChannels()) {
				await message.reply(
					EmbedFormatter.error(
						"Você precisa da permissão **Gerenciar Canais** para renomear o canal de outra pessoa.",
					),
				);
				return;
			}

			const reply = await renomear(
				guild,
				targetId,
				name,
				isSelf ? undefined : userMention(targetId),
			);
			await message.reply(reply);
			return;
		}

		if (sub === "geradores" || sub === "apelidos") {
			if (!hasManageChannels()) {
				await message.reply(
					EmbedFormatter.error(
						"Você precisa da permissão **Gerenciar Canais** para isso.",
					),
				);
				return;
			}

			const reply =
				sub === "geradores"
					? await buildGeneratorsEmbed(guild.id)
					: await buildApelidosEmbed(guild.id);
			await message.reply(reply);
			return;
		}

		if (sub === "gerador") {
			if (!hasManageChannels()) {
				await message.reply(
					EmbedFormatter.error(
						"Você precisa da permissão **Gerenciar Canais** para isso.",
					),
				);
				return;
			}

			const channel = await args.getChannel("canal");
			if (!channel || channel.type !== ChannelType.GuildVoice) {
				await message.reply(
					EmbedFormatter.warn("Aponte para um canal de voz."),
				);
				return;
			}

			const reply = await toggleGenerator(guild.id, channel.id, channel.name);
			await message.reply(reply);
			return;
		}

		await message.reply(
			EmbedFormatter.warn(
				"Use `renomear`, `gerador`, `geradores` ou `apelidos`.",
			),
		);
	},
});

/**
 * Salva o nome como apelido (vale pros próximos canais temporários do usuário) e já renomeia
 * os canais temporários que ele tem abertos agora.
 */
async function renomear(
	guild: Guild,
	userId: string,
	name: string,
	targetLabel: string | undefined,
) {
	if (!name) {
		return EmbedFormatter.warn("Informe o novo nome do canal.");
	}

	if (name.length > MAX_APELIDO_LENGTH) {
		return EmbedFormatter.warn(
			`Nome muito longo (${name.length}/${MAX_APELIDO_LENGTH} caracteres) - encurte e tente de novo.`,
		);
	}

	await setApelido(guild.id, userId, name);

	// Sempre no meio da frase (nunca no início) pra não precisar de lógica de capitalização.
	const subject = targetLabel
		? `os canais temporários de ${targetLabel}`
		: "seus canais temporários";

	const channels = [];
	for (const id of await listOwnedChannels(guild.id, userId)) {
		const channel =
			guild.channels.cache.get(id) ??
			(await guild.channels.fetch(id).catch(() => null));
		if (channel?.isVoiceBased()) channels.push(channel);
	}

	if (!channels.length) {
		return EmbedFormatter.success(
			`A partir de agora, ${subject} vão se chamar **${name}**.`,
		);
	}

	const renamed = Promise.all(channels.map((c) => c.setName(name))).then(
		() => "ok" as const,
		() => "error" as const,
	);
	let timer: NodeJS.Timeout | undefined;
	const result = await Promise.race([
		renamed,
		new Promise<"timeout">((resolve) => {
			timer = setTimeout(() => resolve("timeout"), RENAME_WAIT_MS);
		}),
	]);
	clearTimeout(timer);

	if (result === "ok") {
		return EmbedFormatter.success(
			`Renomeado - ${subject} agora se chamam **${name}**, inclusive os próximos.`,
		);
	}

	if (result === "timeout") {
		return EmbedFormatter.info(
			`Nome salvo - ${subject} vão se chamar **${name}**. O Discord só permite renomear um canal 2 vezes a cada 10 minutos, então o canal atual muda assim que o limite liberar.`,
		);
	}

	return EmbedFormatter.warn(
		`Nome salvo para os próximos canais, mas não consegui renomear o atual - verifique se o bot tem permissão de **Gerenciar Canais** nele.`,
	);
}

async function toggleGenerator(
	guildId: string,
	channelId: string,
	channelName: string,
) {
	if (await isGenerator(channelId)) {
		await removeGenerator(channelId);
		return EmbedFormatter.success(
			`**${channelName}** não é mais um canal gerador.`,
		);
	}

	await addGenerator(guildId, channelId);
	return EmbedFormatter.success(
		`**${channelName}** agora é um canal gerador - entrar nele cria um novo canal temporário.`,
	);
}

async function buildGeneratorsEmbed(guildId: string) {
	const channelIds = await listGenerators(guildId);
	if (!channelIds.length) {
		return EmbedFormatter.info(
			"Nenhum canal gerador configurado neste servidor.",
		);
	}

	const shown = channelIds.slice(0, MAX_LIST_ITEMS);
	const lines = shown.map((id) => `- ${channelMention(id)}`);
	if (channelIds.length > shown.length) {
		lines.push(`... e mais ${channelIds.length - shown.length}.`);
	}

	return EmbedFormatter.info(
		`**Canais geradores (${channelIds.length}):**\n${lines.join("\n")}`,
	);
}

async function buildApelidosEmbed(guildId: string) {
	const rows = await listApelidos(guildId);
	if (!rows.length) {
		return EmbedFormatter.info("Nenhum apelido configurado neste servidor.");
	}

	const shown = rows.slice(0, MAX_LIST_ITEMS);
	const lines = shown.map((r) => `- ${userMention(r.user_id)} → **${r.name}**`);
	if (rows.length > shown.length) {
		lines.push(`... e mais ${rows.length - shown.length}.`);
	}

	return EmbedFormatter.info(
		`**Apelidos (${rows.length}):**\n${lines.join("\n")}`,
	);
}
