import { expect } from "chai";
import { DOC_HASH, MODEL_V1, MODEL_V2, ethers, hashOf, networkHelpers } from "./helpers/setup.ts";

const MODEL_CID = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const CARD_CID = "bafybeihkoviema7g3gxyt6la7vd5ho32ictqbilu3wnlo3rk4qjxwlj7ae";
const CARD_HASH = hashOf("картка моделі");
const ModelStatus = { None: 0n, Active: 1n, Deprecated: 2n } as const;

async function deployFixture() {
  const [admin, other] = await ethers.getSigners();
  const registry = await ethers.deployContract("ModelRegistry", [admin.address], admin);
  return { registry, admin, other };
}

describe("ModelRegistry", function () {
  describe("реєстрація версії моделі", function () {
    it("адміністратор реєструє версію: дані зберігаються, подається ModelRegistered", async function () {
      const { registry, admin } = await networkHelpers.loadFixture(deployFixture);
      await expect(registry.registerModel(MODEL_V1, CARD_HASH, DOC_HASH, MODEL_CID, CARD_CID))
        .to.emit(registry, "ModelRegistered")
        .withArgs(MODEL_V1, admin.address, CARD_HASH, DOC_HASH, MODEL_CID, CARD_CID);

      const [status, registeredAt, registrar, cardHash, dataHash] = await registry.getModel(MODEL_V1);
      expect(status).to.equal(ModelStatus.Active);
      expect(registeredAt).to.equal(BigInt(await networkHelpers.time.latest()));
      expect(registrar).to.equal(admin.address);
      expect(cardHash).to.equal(CARD_HASH);
      expect(dataHash).to.equal(DOC_HASH);
      expect(await registry.isActive(MODEL_V1)).to.equal(true);
    });

    it("версії зберігаються в порядку реєстрації", async function () {
      const { registry } = await networkHelpers.loadFixture(deployFixture);
      await registry.registerModel(MODEL_V1, CARD_HASH, DOC_HASH, MODEL_CID, CARD_CID);
      await registry.registerModel(MODEL_V2, CARD_HASH, DOC_HASH, MODEL_CID, CARD_CID);
      expect(await registry.versions()).to.deep.equal([MODEL_V1, MODEL_V2]);
    });

    it("повторна реєстрація тієї самої версії відхиляється", async function () {
      const { registry } = await networkHelpers.loadFixture(deployFixture);
      await registry.registerModel(MODEL_V1, CARD_HASH, DOC_HASH, MODEL_CID, CARD_CID);
      await expect(registry.registerModel(MODEL_V1, CARD_HASH, DOC_HASH, MODEL_CID, CARD_CID))
        .to.be.revertedWithCustomError(registry, "ModelAlreadyRegistered")
        .withArgs(MODEL_V1);
    });

    it("нульова версія відхиляється", async function () {
      const { registry } = await networkHelpers.loadFixture(deployFixture);
      await expect(registry.registerModel(ethers.ZeroHash, CARD_HASH, DOC_HASH, MODEL_CID, CARD_CID))
        .to.be.revertedWithCustomError(registry, "InvalidModelVersion");
    });

    it("реєстрація без ролі відхиляється", async function () {
      const { registry, other } = await networkHelpers.loadFixture(deployFixture);
      await expect(registry.connect(other).registerModel(MODEL_V1, CARD_HASH, DOC_HASH, MODEL_CID, CARD_CID))
        .to.be.revertedWithCustomError(registry, "AccessControlUnauthorizedAccount")
        .withArgs(other.address, await registry.MODEL_ADMIN_ROLE());
    });

    it("незареєстрована версія має статус None й не є діючою", async function () {
      const { registry } = await networkHelpers.loadFixture(deployFixture);
      const [status] = await registry.getModel(MODEL_V2);
      expect(status).to.equal(ModelStatus.None);
      expect(await registry.isActive(MODEL_V2)).to.equal(false);
    });
  });

  describe("виведення версії з ужитку", function () {
    it("діюча версія виводиться з ужитку: статус Deprecated, запис лишається, подається ModelDeprecated", async function () {
      const { registry, admin } = await networkHelpers.loadFixture(deployFixture);
      await registry.registerModel(MODEL_V1, CARD_HASH, DOC_HASH, MODEL_CID, CARD_CID);
      await expect(registry.deprecateModel(MODEL_V1)).to.emit(registry, "ModelDeprecated").withArgs(MODEL_V1, admin.address);
      const [status, , registrar] = await registry.getModel(MODEL_V1);
      expect(status).to.equal(ModelStatus.Deprecated);
      expect(registrar).to.equal(admin.address);
      expect(await registry.isActive(MODEL_V1)).to.equal(false);
    });

    it("невідому або вже виведену версію вивести не можна", async function () {
      const { registry } = await networkHelpers.loadFixture(deployFixture);
      await expect(registry.deprecateModel(MODEL_V1))
        .to.be.revertedWithCustomError(registry, "ModelNotActive")
        .withArgs(MODEL_V1, ModelStatus.None);
      await registry.registerModel(MODEL_V1, CARD_HASH, DOC_HASH, MODEL_CID, CARD_CID);
      await registry.deprecateModel(MODEL_V1);
      await expect(registry.deprecateModel(MODEL_V1))
        .to.be.revertedWithCustomError(registry, "ModelNotActive")
        .withArgs(MODEL_V1, ModelStatus.Deprecated);
    });

    it("виведена з ужитку версія не може бути зареєстрована знову", async function () {
      const { registry } = await networkHelpers.loadFixture(deployFixture);
      await registry.registerModel(MODEL_V1, CARD_HASH, DOC_HASH, MODEL_CID, CARD_CID);
      await registry.deprecateModel(MODEL_V1);
      await expect(registry.registerModel(MODEL_V1, CARD_HASH, DOC_HASH, MODEL_CID, CARD_CID))
        .to.be.revertedWithCustomError(registry, "ModelAlreadyRegistered");
    });

    it("виведення без ролі відхиляється", async function () {
      const { registry, other } = await networkHelpers.loadFixture(deployFixture);
      await registry.registerModel(MODEL_V1, CARD_HASH, DOC_HASH, MODEL_CID, CARD_CID);
      await expect(registry.connect(other).deprecateModel(MODEL_V1))
        .to.be.revertedWithCustomError(registry, "AccessControlUnauthorizedAccount");
    });
  });

  describe("аварійна зупинка", function () {
    it("під час зупинки реєстрація й виведення блокуються, читання працює", async function () {
      const { registry } = await networkHelpers.loadFixture(deployFixture);
      await registry.registerModel(MODEL_V1, CARD_HASH, DOC_HASH, MODEL_CID, CARD_CID);
      await registry.pause();
      await expect(registry.registerModel(MODEL_V2, CARD_HASH, DOC_HASH, MODEL_CID, CARD_CID))
        .to.be.revertedWithCustomError(registry, "EnforcedPause");
      await expect(registry.deprecateModel(MODEL_V1)).to.be.revertedWithCustomError(registry, "EnforcedPause");
      expect(await registry.isActive(MODEL_V1)).to.equal(true);
      await registry.unpause();
      await registry.registerModel(MODEL_V2, CARD_HASH, DOC_HASH, MODEL_CID, CARD_CID);
    });

    it("зупинити й відновити роботу може лише адміністратор", async function () {
      const { registry, other } = await networkHelpers.loadFixture(deployFixture);
      await expect(registry.connect(other).pause()).to.be.revertedWithCustomError(registry, "AccessControlUnauthorizedAccount");
      await registry.pause();
      await expect(registry.connect(other).unpause()).to.be.revertedWithCustomError(registry, "AccessControlUnauthorizedAccount");
    });
  });
});
