// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

/// @title TestReceiver — тестовий контракт-отримувач (НЕ для розгортання в мережах)
/// @notice Використовується лише в тестах: власник токена, що може прийняти, відхилити або спробувати повторно
///         увійти під час виведення коштів (перевірка схеми «зарахування й виведення» та ReentrancyGuard).
contract TestReceiver {
    enum Mode {
        Accept,
        Reject,
        Reenter
    }

    Mode public mode;
    bool public reentrancyBlocked;
    /// @notice Дані реверту повторного виклику (за ними видно, яка саме перевірка його відбила).
    bytes public reentryError;
    uint256 public received;

    receive() external payable {
        received += msg.value;
        if (mode == Mode.Reject) revert("rejected");
        if (mode == Mode.Reenter) {
            // спроба повторного входу в withdraw того контракту, що надсилає кошти
            (bool ok, bytes memory data) = msg.sender.call(abi.encodeWithSignature("withdraw()"));
            reentrancyBlocked = !ok;
            reentryError = data;
        }
    }

    function setMode(Mode newMode) external {
        mode = newMode;
    }

    function fund(address target, uint256 orderId) external payable {
        (bool ok, bytes memory data) = target.call{value: msg.value}(abi.encodeWithSignature("fundOrder(uint256)", orderId));
        _bubble(ok, data);
    }

    function cancel(address target, uint256 orderId) external {
        (bool ok, bytes memory data) = target.call(abi.encodeWithSignature("cancelOrder(uint256)", orderId));
        _bubble(ok, data);
    }

    function withdrawFrom(address target) external {
        (bool ok, bytes memory data) = target.call(abi.encodeWithSignature("withdraw()"));
        _bubble(ok, data);
    }

    function _bubble(bool ok, bytes memory data) private pure {
        if (!ok) {
            assembly {
                revert(add(data, 32), mload(data))
            }
        }
    }
}
